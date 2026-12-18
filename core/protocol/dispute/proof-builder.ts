import { exclusiveUnixMsBigIntToUnixS } from '../units';
import { Packr } from 'msgpackr/pack';
import { ethers } from 'ethers';
import { LIMITS } from '../../config/constants';
import type { AccountReplica, AccountState, Delta } from '../../types/account.js';
import {
  BATCH_ABI,
  PROOF_BODY_ABI,
  type ProofBodyResult,
  type RuntimeAllowance,
  type RuntimeBatch,
  type RuntimePayment,
  type RuntimeProofBody,
  type RuntimePull,
  type RuntimeSwap,
  type RuntimeTermLoan,
  type RuntimeTransformerClause,
} from './proof-body.ts';
import { sortTransformerEntries } from '../transform/transformer-ordering';
import { normalizeAccountWatchSeed } from '../identity/account-watch-seed';
import { HASHLADDER_MAX_FILL_RATIO } from '../htlc/hash-ladder.ts';
import { assertDisputeProofBodyWithinContractLimits } from '../../jurisdiction/machine/batch/index.ts';
import { compareStableText } from '../serialization';
import { abiSchemaFromFragment, encodeAbi } from '../crypto/abi-encode';
import { deriveSwapOffdeltaChanges } from '../../books/swap/swap-execution.ts';
import { deriveSide } from '../../books/swap/types.ts';
import { deriveTransferOffdeltaChange } from '../transform/delta-movement';
import {
  hashCooperativeUpdateHankoPayload,
  hashDisputeProofHankoPayload,
  type DepositoryHankoDomain,
} from '../../hanko/onchain-domain.ts';
import { keccakHexHash } from '../crypto/keccak-text';
import { assertSignedAmount, assertInt512, encodeInt512, encodeSignedAmount } from '../crypto/abi-money';
import { UINT256_MAX } from '../boundary/integer-ranges';
import { assertLendingCovenant, lendingMaximumAmount } from './lending-covenant';
import type {
  ProofBodyStruct,
  TransformerClauseStruct,
} from '../../../jurisdictions/typechain-types/Depository.sol/Depository';
import type { ClauseEvaluator } from '../../../jurisdictions/typechain-types/ClauseEvaluator.sol/ClauseEvaluator';

export type { DepositoryHankoDomain } from '../../hanko/onchain-domain.ts';

/**
 * Bound each scalar ProofBody atom before its hash enters consensus. The
 * Account envelope is a Patricia value graph, so the whole ProofBody is not a
 * LevelDB leaf: arrays/records become branches and their scalar values become
 * leaves. Measuring the whole object here used to reject a perfectly storable
 * proof once unrelated swaps and pulls together crossed 9 KB.
 *
 * `encodedBatch` is the only potentially growing scalar in a transformer
 * clause. Measure its exact canonical storage encoding, not ABI bytes or a
 * heuristic, so consensus never signs a value that the WAL cannot persist.
 */
export const MAX_ACCOUNT_DISPUTE_PROOF_ATOM_BYTES = LIMITS.MAX_STORAGE_VALUE_BYTES;

// Same Packr + magic-byte envelope as storage msgpack rows. Protocol must not
// import storage; this is the exact `{kind:'atom', value}` record the WAL writes.
const ATOM_MSGPACK = new Packr({ mapsAsObjects: false, structuredClone: true });
const storageAtomBytes = (encodedBatch: string): number => {
  const body = ATOM_MSGPACK.pack({ kind: 'atom', value: encodedBatch });
  return 1 + (body instanceof Uint8Array ? body.byteLength : Buffer.from(body).byteLength);
};

export class AccountDisputeProofBudgetError extends Error {
  constructor(
    readonly encodedBytes: number,
    readonly transformerIndex: number,
  ) {
    super(
      `ACCOUNT_DISPUTE_PROOF_ATOM_BYTES_EXCEEDED:` +
        `transformer=${transformerIndex}:` +
        `${encodedBytes}/${MAX_ACCOUNT_DISPUTE_PROOF_ATOM_BYTES}`,
    );
    this.name = 'AccountDisputeProofBudgetError';
  }
}

type DisputeHashState = Pick<AccountState, 'leftEntity' | 'rightEntity' | 'watchSeed'>;
type SettlementHashState = Pick<AccountState, 'leftEntity' | 'rightEntity'>;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
// Direct encoder (byte-identical to AbiCoder for these fragments; see abi-encode.ts).
const PROOF_BODY_SCHEMA = abiSchemaFromFragment(PROOF_BODY_ABI);
const DELTA_BATCH_SCHEMA = abiSchemaFromFragment(BATCH_ABI);

const encodeProofBodyStruct = (proofBody: ProofBodyStruct): string => encodeAbi(PROOF_BODY_SCHEMA, proofBody);

export const hashProofBodyStruct = (proofBody: ProofBodyStruct): string =>
  keccakHexHash(encodeProofBodyStruct(proofBody));

const isUsableContractAddress = (address: string | null | undefined): address is string =>
  typeof address === 'string' && ethers.isAddress(address) && address !== ZERO_ADDRESS;

const requireContractAddress = (label: string, address: string | null | undefined): string => {
  if (!isUsableContractAddress(address)) {
    throw new Error(`MISSING_${label.toUpperCase()}_ADDRESS`);
  }
  return address;
};

const assertProofDeltaDomains = (tokenId: number, ondelta: bigint, offdelta: bigint): void => {
  // Stored allocation and signed offdelta are Int512; Solidity combines them
  // in Int768 before enforcing uint256 custody and Uint512 debt. A negative
  // int256 endpoint is valid and must never block a newly signed proof.
  assertInt512(ondelta, `PROOFBODY_ONDELTA:token=${tokenId}`);
  assertInt512(offdelta, `PROOFBODY_OFFDELTA:token=${tokenId}`);
};

const addDeltaAllowance = (
  allowances: Map<number, { leftAllowance: bigint; rightAllowance: bigint }>,
  deltaIndex: number,
  signedDiff: bigint,
): void => {
  if (signedDiff === 0n) return;
  const entry = allowances.get(deltaIndex) ?? { leftAllowance: 0n, rightAllowance: 0n };
  if (signedDiff > 0n) entry.leftAllowance += signedDiff;
  else entry.rightAllowance += -signedDiff;
  allowances.set(deltaIndex, entry);
};

function buildTransformerAllowances(batch: RuntimeBatch): RuntimeAllowance[] {
  const allowances = new Map<number, { leftAllowance: bigint; rightAllowance: bigint }>();

  for (const payment of batch.payments) {
    addDeltaAllowance(allowances, payment.deltaIndex, payment.amount);
  }
  for (const swap of batch.swaps) {
    const change = deriveSwapOffdeltaChanges((swap.flags & 1) !== 0, swap.addAmount, swap.subAmount);
    addDeltaAllowance(allowances, swap.addDeltaIndex, change.give);
    addDeltaAllowance(allowances, swap.subDeltaIndex, change.want);
  }
  for (const pull of batch.pulls) {
    addDeltaAllowance(allowances, pull.deltaIndex, pull.amount);
  }
  for (const savings of batch.loans) {
    const maximum = lendingMaximumAmount(savings);
    addDeltaAllowance(allowances, savings.deltaIndex, savings.creditorIsLeft ? maximum : -maximum);
  }

  return Array.from(allowances.entries())
    .sort(([a], [b]) => a - b)
    .map(([deltaIndex, allowance]) => ({
      deltaIndex,
      rightAllowance: allowance.rightAllowance,
      leftAllowance: allowance.leftAllowance,
    }));
}

type ProofDeltaIndex = {
  tokenIds: number[];
  offdeltas: bigint[];
  byTokenId: Map<number, number>;
};

const buildProofDeltaIndex = (
  account: Pick<AccountReplica, 'state'>,
  deltaOverrides?: ReadonlyMap<number, Delta>,
): ProofDeltaIndex => {
  const tokenIds: number[] = [];
  const offdeltas: bigint[] = [];
  const byTokenId = new Map<number, number>();
  const projected = new Map(account.state.deltas.entries());
  for (const [tokenId, delta] of deltaOverrides ?? []) projected.set(tokenId, delta);
  const sorted = Array.from(projected).sort(([left], [right]) => left - right);
  for (const [tokenId, delta] of sorted) {
    assertProofDeltaDomains(tokenId, delta.ondelta ?? 0n, delta.offdelta);
    byTokenId.set(tokenId, tokenIds.length);
    tokenIds.push(tokenId);
    // The contract combines this off-chain component with stored ondelta.
    offdeltas.push(delta.offdelta);
  }
  return { tokenIds, offdeltas, byTokenId };
};

const requireProofDeltaIndex = (index: ReadonlyMap<number, number>, tokenId: number, error: string): number => {
  const deltaIndex = index.get(tokenId);
  if (deltaIndex === undefined) throw new Error(error);
  return deltaIndex;
};

const buildProofPayments = (account: Pick<AccountReplica, 'state'>, deltaIndex: ReadonlyMap<number, number>): RuntimePayment[] =>
  sortTransformerEntries(account.state.locks.entries()).map(([lockId, lock]) => {
    const revealedUntilTimestamp = exclusiveUnixMsBigIntToUnixS(lock.timelock, `HTLC_LOCK_INVALID_TIMELOCK:${lockId}`);
    return {
      deltaIndex: requireProofDeltaIndex(
        deltaIndex,
        lock.tokenId,
        `PROOF_BODY_LOCK_TOKEN_MISSING:${lockId}:${lock.tokenId}`,
      ),
      amount: deriveTransferOffdeltaChange(lock.senderIsLeft, lock.amount),
      revealedUntilTimestamp,
      hash: lock.hashlock,
    };
  });

const buildProofSwaps = (account: Pick<AccountReplica, 'state'>, deltaIndex: ReadonlyMap<number, number>): RuntimeSwap[] =>
  sortTransformerEntries(account.state.swapOffers.entries()).flatMap(([offerId, offer]) => {
    if (offer.crossJurisdiction) return [];
    return [
      {
        flags:
          (offer.makerIsLeft ? 1 : 0) |
          (offer.timeInForce === 2 ? 2 : 0) |
          (deriveSide(offer.giveTokenId, offer.wantTokenId) === 1 ? 4 : 0),
        addDeltaIndex: requireProofDeltaIndex(
          deltaIndex,
          offer.giveTokenId,
          `PROOF_BODY_SWAP_TOKEN_MISSING:${offerId}:give=${offer.giveTokenId}:want=${offer.wantTokenId}`,
        ),
        addAmount: offer.giveAmount,
        subDeltaIndex: requireProofDeltaIndex(
          deltaIndex,
          offer.wantTokenId,
          `PROOF_BODY_SWAP_TOKEN_MISSING:${offerId}:give=${offer.giveTokenId}:want=${offer.wantTokenId}`,
        ),
        subAmount: offer.wantAmount,
      },
    ];
  });

const buildProofPulls = (account: Pick<AccountReplica, 'state'>, deltaIndex: ReadonlyMap<number, number>): RuntimePull[] =>
  sortTransformerEntries((account.state.pulls ?? new Map()).entries()).map(([pullId, pull]) => ({
    deltaIndex: requireProofDeltaIndex(
      deltaIndex,
      pull.tokenId,
      `PROOF_BODY_PULL_TOKEN_MISSING:${pullId}:${pull.tokenId}`,
    ),
    amount: pull.amount,
    claimedRatio: Math.max(0, Math.min(HASHLADDER_MAX_FILL_RATIO, Math.floor(Number(pull.claimedRatio ?? 0)))),
    deadline: pull.deadline,
    fullHash: pull.fullHash,
    partialRoot: pull.partialRoot,
    targetRole: pull.crossJurisdiction?.leg === 'target',
  }));

const buildSubcontractTransformers = (
  account: Pick<AccountReplica, 'state'>,
  tokenCount: number,
  clauseEvaluatorAddress: string,
): RuntimeTransformerClause[] => {
  const evaluatorLower = clauseEvaluatorAddress.toLowerCase();
  return Array.from(account.state.subcontracts ?? [])
    .sort(([left], [right]) => compareStableText(left, right))
    .flatMap(([subcontractId, subcontract]) => {
      if ('kind' in subcontract) return [];
      const transformerAddress = requireContractAddress(`subcontract_${subcontractId}`, subcontract.transformerAddress);
      if (transformerAddress.toLowerCase() === evaluatorLower) {
        throw new Error(`SUBCONTRACT_TRANSFORMER_COLLIDES_WITH_EVALUATOR:${subcontractId}:${transformerAddress}`);
      }
      if (!ethers.isHexString(subcontract.encodedBatch)) {
        throw new Error(`SUBCONTRACT_ENCODED_BATCH_INVALID:${subcontractId}`);
      }
      const seenIndices = new Set<number>();
      const allowances = subcontract.allowances
        .map(allowance => {
          const idx = allowance.deltaIndex;
          if (!Number.isInteger(idx) || idx < 0 || idx >= tokenCount) {
            throw new Error(`SUBCONTRACT_ALLOWANCE_INDEX_OUT_OF_RANGE:${subcontractId}:${String(idx)}`);
          }
          if (seenIndices.has(idx)) {
            throw new Error(`SUBCONTRACT_ALLOWANCE_INDEX_DUPLICATE:${subcontractId}:${idx}`);
          }
          seenIndices.add(idx);
          return { ...allowance };
        })
        .sort((left, right) => left.deltaIndex - right.deltaIndex);
      return {
        transformerAddress,
        encodedBatch: subcontract.encodedBatch,
        allowances,
      };
    });
};

const buildProofTermLoans = (account: Pick<AccountReplica, 'state'>, deltaIndex: ReadonlyMap<number, number>): RuntimeTermLoan[] =>
  sortTransformerEntries((account.state.subcontracts ?? new Map()).entries()).flatMap(([id, claim]) => {
    if (!('kind' in claim)) return [];
    assertLendingCovenant(claim);
    return [{
      deltaIndex: requireProofDeltaIndex(deltaIndex, claim.tokenId, `SAVINGS_PROOF_TOKEN_MISSING:${id}`),
      creditorIsLeft: claim.creditorIsLeft,
      principal: claim.principal,
      interestBps: claim.interestBps,
      openedAt: claim.openedAt,
      accruedAt: claim.accruedAt,
      accruedInterest: claim.accruedInterest,
      interestRemainder: claim.interestRemainder,
      termMs: claim.termMs,
      lateMs: claim.lateMs,
    }];
  });

const EMPTY_BATCH_HEX_LENGTH = 2 + 9 * 64;
const BATCH_ITEM_ABI_WORDS = { payment: 5, swap: 5, pull: 8, loan: 10 } as const;

const computeMaxItemsPerBatchAtom = (itemWords: number): number => {
  const perItemHex = itemWords * 64;
  let count = 0;
  while (storageAtomBytes('0x'.padEnd(EMPTY_BATCH_HEX_LENGTH + (count + 1) * perItemHex, '0')) < MAX_ACCOUNT_DISPUTE_PROOF_ATOM_BYTES) {
    count += 1;
  }
  return count;
};

const MAX_ITEMS_PER_BATCH_ATOM = {
  payment: computeMaxItemsPerBatchAtom(BATCH_ITEM_ABI_WORDS.payment),
  swap: computeMaxItemsPerBatchAtom(BATCH_ITEM_ABI_WORDS.swap),
  pull: computeMaxItemsPerBatchAtom(BATCH_ITEM_ABI_WORDS.pull),
  loan: computeMaxItemsPerBatchAtom(BATCH_ITEM_ABI_WORDS.loan),
} as const;

type AllowanceBounds = Map<number, { leftAllowance: bigint; rightAllowance: bigint }>;

const allowanceFits = (bounds: AllowanceBounds, deltaIndex: number, signedDiff: bigint): boolean => {
  if (signedDiff === 0n) return true;
  const entry = bounds.get(deltaIndex);
  if (signedDiff > 0n) return (entry?.leftAllowance ?? 0n) + signedDiff <= UINT256_MAX;
  return (entry?.rightAllowance ?? 0n) + -signedDiff <= UINT256_MAX;
};

const chunkProofItems = <T>(
  items: T[],
  maxItems: number,
  makeBatch: (chunk: T[]) => RuntimeBatch,
  itemFits: (bounds: AllowanceBounds, item: T) => boolean,
  addItem: (bounds: AllowanceBounds, item: T) => void,
): RuntimeBatch[] => {
  if (items.length === 0) return [];
  const batches: RuntimeBatch[] = [];
  let chunk: T[] = [];
  const bounds: AllowanceBounds = new Map();
  for (const item of items) {
    if (chunk.length < maxItems && itemFits(bounds, item)) {
      chunk.push(item);
      addItem(bounds, item);
      continue;
    }
    if (chunk.length > 0) {
      batches.push(makeBatch(chunk));
      chunk = [];
      bounds.clear();
    }
    if (maxItems < 1 || !itemFits(bounds, item)) {
      throw new AccountDisputeProofBudgetError(
        storageAtomBytes(encodeAbi(DELTA_BATCH_SCHEMA, runtimeToBatchStruct(makeBatch([item])))),
        batches.length,
      );
    }
    chunk.push(item);
    addItem(bounds, item);
  }
  if (chunk.length > 0) batches.push(makeBatch(chunk));
  return batches;
};

const chunkProofPayments = (items: RuntimePayment[]): RuntimeBatch[] =>
  chunkProofItems(
    items,
    MAX_ITEMS_PER_BATCH_ATOM.payment,
    payments => ({ payments, swaps: [], pulls: [], loans: [] }),
    (bounds, p) => allowanceFits(bounds, p.deltaIndex, p.amount),
    (bounds, p) => addDeltaAllowance(bounds, p.deltaIndex, p.amount),
  );

const chunkProofSwaps = (items: RuntimeSwap[]): RuntimeBatch[] =>
  chunkProofItems(
    items,
    MAX_ITEMS_PER_BATCH_ATOM.swap,
    swaps => ({ payments: [], swaps, pulls: [], loans: [] }),
    (bounds, s) => {
      const c = deriveSwapOffdeltaChanges((s.flags & 1) !== 0, s.addAmount, s.subAmount);
      return allowanceFits(bounds, s.addDeltaIndex, c.give) && allowanceFits(bounds, s.subDeltaIndex, c.want);
    },
    (bounds, s) => {
      const c = deriveSwapOffdeltaChanges((s.flags & 1) !== 0, s.addAmount, s.subAmount);
      addDeltaAllowance(bounds, s.addDeltaIndex, c.give);
      addDeltaAllowance(bounds, s.subDeltaIndex, c.want);
    },
  );

const chunkProofPulls = (items: RuntimePull[]): RuntimeBatch[] =>
  chunkProofItems(
    items,
    MAX_ITEMS_PER_BATCH_ATOM.pull,
    pulls => ({ payments: [], swaps: [], pulls, loans: [] }),
    (bounds, p) => allowanceFits(bounds, p.deltaIndex, p.amount),
    (bounds, p) => addDeltaAllowance(bounds, p.deltaIndex, p.amount),
  );

const chunkProofTermLoans = (items: RuntimeTermLoan[]): RuntimeBatch[] =>
  chunkProofItems(
    items,
    MAX_ITEMS_PER_BATCH_ATOM.loan,
    loans => ({ payments: [], swaps: [], pulls: [], loans }),
    (bounds, s) => {
      const max = lendingMaximumAmount(s);
      return allowanceFits(bounds, s.deltaIndex, s.creditorIsLeft ? max : -max);
    },
    (bounds, s) => {
      const max = lendingMaximumAmount(s);
      addDeltaAllowance(bounds, s.deltaIndex, s.creditorIsLeft ? max : -max);
    },
  );

/** One ephemeral ordered plan owns both signed clauses and positional arguments. */
export const buildCanonicalProofBatches = (
  account: Pick<AccountReplica, 'state'>,
  deltaIndex: ReadonlyMap<number, number> = buildProofDeltaIndex(account).byTokenId,
): RuntimeBatch[] => [
  ...chunkProofPayments(buildProofPayments(account, deltaIndex)),
  ...chunkProofSwaps(buildProofSwaps(account, deltaIndex)),
  ...chunkProofPulls(buildProofPulls(account, deltaIndex)),
  ...chunkProofTermLoans(buildProofTermLoans(account, deltaIndex)),
];

const countCategoryBatches = (
  count: number,
  maxItems: number,
  sumLeft: bigint,
  sumRight: bigint,
  countExact: () => number,
): number => {
  if (count === 0) return 0;
  if (maxItems >= 1 && sumLeft <= UINT256_MAX && sumRight <= UINT256_MAX) {
    return Math.ceil(count / maxItems);
  }
  return countExact();
};

export type CanonicalProofFootprint = Readonly<{
  sameJSwaps: number;
  savings: number;
  batches: number;
  hasOpaqueSubcontract: boolean;
}>;

/** Exact canonical batch count and condition counts in one pass, without sorting or ABI encoding when total allowances stay within uint256. */
export const summarizeCanonicalProofFootprint = (state: AccountState): CanonicalProofFootprint => {
  const subcontracts = state.subcontracts;
  if (subcontracts && subcontracts.size > 0) {
    for (const claim of subcontracts.values()) {
      if (!('kind' in claim)) {
        return { sameJSwaps: 0, savings: 0, batches: 0, hasOpaqueSubcontract: true };
      }
    }
  }
  for (const [tokenId, delta] of state.deltas) {
    assertProofDeltaDomains(tokenId, delta.ondelta ?? 0n, delta.offdelta);
  }
  let deltaIndex: ReadonlyMap<number, number> | undefined;
  const getDeltaIndex = (): ReadonlyMap<number, number> => (deltaIndex ??= buildProofDeltaIndex({ state }).byTokenId);

  let loanCount = 0;
  let loanLeft = 0n;
  let loanRight = 0n;
  if (subcontracts && subcontracts.size > 0) {
    for (const [id, claim] of subcontracts) {
      if (!('kind' in claim)) continue;
      assertLendingCovenant(claim);
      if (!state.deltas.has(claim.tokenId)) throw new Error(`SAVINGS_PROOF_TOKEN_MISSING:${id}`);
      const max = lendingMaximumAmount(claim);
      if (claim.creditorIsLeft) loanLeft += max;
      else loanRight += max;
      loanCount += 1;
    }
  }

  let payLeft = 0n;
  let payRight = 0n;
  for (const [lockId, lock] of state.locks) {
    exclusiveUnixMsBigIntToUnixS(lock.timelock, `HTLC_LOCK_INVALID_TIMELOCK:${lockId}`);
    if (!state.deltas.has(lock.tokenId)) throw new Error(`PROOF_BODY_LOCK_TOKEN_MISSING:${lockId}:${lock.tokenId}`);
    const signed = deriveTransferOffdeltaChange(lock.senderIsLeft, lock.amount);
    if (signed > 0n) payLeft += signed;
    else if (signed < 0n) payRight += -signed;
  }
  let batches = countCategoryBatches(
    state.locks.size,
    MAX_ITEMS_PER_BATCH_ATOM.payment,
    payLeft,
    payRight,
    () => chunkProofPayments(buildProofPayments({ state }, getDeltaIndex())).length,
  );

  let swapCount = 0;
  let swapLeft = 0n;
  let swapRight = 0n;
  for (const [offerId, offer] of state.swapOffers) {
    if (offer.crossJurisdiction) continue;
    if (!state.deltas.has(offer.giveTokenId) || !state.deltas.has(offer.wantTokenId)) {
      throw new Error(`PROOF_BODY_SWAP_TOKEN_MISSING:${offerId}:give=${offer.giveTokenId}:want=${offer.wantTokenId}`);
    }
    if (offer.giveAmount < 0n || offer.wantAmount < 0n) {
      throw new Error(`SWAP_SETTLEMENT_AMOUNT_NEGATIVE:${offer.giveAmount}:${offer.wantAmount}`);
    }
    swapCount += 1;
    if (offer.makerIsLeft) {
      swapRight += offer.giveAmount;
      swapLeft += offer.wantAmount;
    } else {
      swapLeft += offer.giveAmount;
      swapRight += offer.wantAmount;
    }
  }
  batches += countCategoryBatches(
    swapCount,
    MAX_ITEMS_PER_BATCH_ATOM.swap,
    swapLeft,
    swapRight,
    () => chunkProofSwaps(buildProofSwaps({ state }, getDeltaIndex())).length,
  );

  let pullLeft = 0n;
  let pullRight = 0n;
  const pulls = state.pulls;
  if (pulls && pulls.size > 0) {
    for (const [pullId, pull] of pulls) {
      if (!state.deltas.has(pull.tokenId)) throw new Error(`PROOF_BODY_PULL_TOKEN_MISSING:${pullId}:${pull.tokenId}`);
      if (pull.amount > 0n) pullLeft += pull.amount;
      else if (pull.amount < 0n) pullRight += -pull.amount;
    }
    batches += countCategoryBatches(
      pulls.size,
      MAX_ITEMS_PER_BATCH_ATOM.pull,
      pullLeft,
      pullRight,
      () => chunkProofPulls(buildProofPulls({ state }, getDeltaIndex())).length,
    );
  }

  batches += countCategoryBatches(
    loanCount,
    MAX_ITEMS_PER_BATCH_ATOM.loan,
    loanLeft,
    loanRight,
    () => chunkProofTermLoans(buildProofTermLoans({ state }, getDeltaIndex())).length,
  );

  return { sameJSwaps: swapCount, savings: loanCount, batches, hasOpaqueSubcontract: false };
};

const buildProofTransformers = (
  account: AccountReplica,
  deltaIndex: ReadonlyMap<number, number>,
  clauseEvaluatorAddress: string,
): RuntimeTransformerClause[] => {
  const tokenCount = deltaIndex.size;
  const batches = buildCanonicalProofBatches(account, deltaIndex);
  if (batches.length === 0) return buildSubcontractTransformers(account, tokenCount, clauseEvaluatorAddress);
  const transformerAddress = requireContractAddress('clause_evaluator', clauseEvaluatorAddress);
  // ClauseEvaluator executes clauses sequentially. The canonical order
  // payment→swap→pull→savings preserves every obligation and its order. Each
  // stock clause fits the exact storage atom and uint256 allowance domains;
  // chunking cannot alter its linear authorized movements. Argument generation
  // uses this same plan, including each swap chunk's counterparty-owned ratio
  // positions. Never interleave user subcontracts with this canonical prefix.
  const batchTransformers: RuntimeTransformerClause[] = batches.map(batch => ({
    transformerAddress,
    batch,
    allowances: buildTransformerAllowances(batch),
  }));
  return [...batchTransformers, ...buildSubcontractTransformers(account, tokenCount, clauseEvaluatorAddress)];
};

/**
 * Build ABI-encoded ProofBody from AccountReplica state
 *
 * This is the core function that transforms runtime state into on-chain proof format.
 * The resulting proofBodyHash is signed during bilateral consensus.
 *
 * @param account - Current bilateral account state
 * @param clauseEvaluatorAddress - Exact address resolved by the caller from
 *   this Account's trusted (chainId, Depository) jurisdiction replica. Keeping
 *   it explicit prevents one runtime or chain from changing another runtime's
 *   signed ProofBody through process-global configuration.
 * @returns ProofBodyResult with runtime, struct, encoded, and hash forms
 */
export function buildAccountProofBody(
  account: AccountReplica,
  clauseEvaluatorAddress: string,
  deltaOverrides?: ReadonlyMap<number, Delta>,
): ProofBodyResult {
  const deltaIndex = buildProofDeltaIndex(account, deltaOverrides);
  const runtimeProofBody: RuntimeProofBody = {
    watchSeed: normalizeAccountWatchSeed(account.state.watchSeed, 'PROOF_BODY'),
    leftResponseSeconds: account.state.disputeConfig.leftResponseSeconds,
    rightResponseSeconds: account.state.disputeConfig.rightResponseSeconds,
    offdeltas: deltaIndex.offdeltas,
    tokenIds: deltaIndex.tokenIds,
    transformers: buildProofTransformers(account, deltaIndex.byTokenId, clauseEvaluatorAddress),
  };
  const proofBodyStruct = runtimeToProofBodyStruct(runtimeProofBody);
  // This is the final boundary before the hash enters a validator's Hanko.
  // Later J-submit validation cannot repair an already-certified invalid body.
  const encodedProofBody = encodeProofBodyStruct(proofBodyStruct);
  // Contract executability is the outer protocol boundary and retains its
  // canonical failure code even when the same body also exceeds local storage.
  assertDisputeProofBodyWithinContractLimits(proofBodyStruct, 'account.signing', encodedProofBody);
  for (const [transformerIndex, transformer] of proofBodyStruct.transformers.entries()) {
    const atomBytes = storageAtomBytes(
      typeof transformer.encodedBatch === 'string'
        ? transformer.encodedBatch
        : ethers.hexlify(transformer.encodedBatch),
    );
    if (atomBytes >= MAX_ACCOUNT_DISPUTE_PROOF_ATOM_BYTES) {
      throw new AccountDisputeProofBudgetError(atomBytes, transformerIndex);
    }
  }
  const proofBodyHash = keccakHexHash(encodedProofBody);
  return {
    runtimeProofBody,
    proofBodyStruct,
    encodedProofBody,
    proofBodyHash,
  };
}

/**
 * Convert RuntimeProofBody to ABI-compatible ProofBodyStruct
 */
function runtimeToBatchStruct(batch: RuntimeBatch): ClauseEvaluator.BatchStruct {
  return {
    payment: batch.payments.map(p => ({
      deltaIndex: BigInt(p.deltaIndex),
      amount: encodeSignedAmount(p.amount),
      revealedUntilTimestamp: BigInt(p.revealedUntilTimestamp),
      hash: p.hash,
    })),
    swap: batch.swaps.map(s => ({
      flags: s.flags,
      addDeltaIndex: BigInt(s.addDeltaIndex),
      addAmount: s.addAmount,
      subDeltaIndex: BigInt(s.subDeltaIndex),
      subAmount: s.subAmount,
    })),
    pull: batch.pulls.map(p => ({
      deltaIndex: BigInt(p.deltaIndex),
      amount: encodeSignedAmount(p.amount),
      claimedRatio: p.claimedRatio,
      deadline: p.deadline,
      fullHash: p.fullHash,
      partialRoot: p.partialRoot,
      targetRole: p.targetRole === true,
    })),
    loans: batch.loans.map(s => ({ ...s, deltaIndex: BigInt(s.deltaIndex), interestBps: BigInt(s.interestBps), openedAt: BigInt(s.openedAt), accruedAt: BigInt(s.accruedAt), termMs: BigInt(s.termMs), lateMs: BigInt(s.lateMs) })),
  };
}

function runtimeToProofBodyStruct(runtime: RuntimeProofBody): ProofBodyStruct {
  const transformers: TransformerClauseStruct[] = runtime.transformers.map(t => {
    const encodedBatch =
      'encodedBatch' in t ? t.encodedBatch : encodeAbi(DELTA_BATCH_SCHEMA, runtimeToBatchStruct(t.batch));

    return {
      transformerAddress: t.transformerAddress,
      encodedBatch,
      allowances: t.allowances.map(a => ({
        deltaIndex: BigInt(a.deltaIndex),
        rightAllowance: a.rightAllowance,
        leftAllowance: a.leftAllowance,
      })),
    };
  });

  return {
    watchSeed: runtime.watchSeed,
    leftResponseSeconds: runtime.leftResponseSeconds,
    rightResponseSeconds: runtime.rightResponseSeconds,
    offdeltas: runtime.offdeltas.map(encodeInt512),
    tokenIds: runtime.tokenIds.map(id => BigInt(id)),
    transformers,
  };
}

function getCanonicalAccountKey(account: DisputeHashState): string {
  const leftEntity = String(account.leftEntity).toLowerCase();
  const rightEntity = String(account.rightEntity).toLowerCase();
  const [first, second] =
    leftEntity < rightEntity ? [account.leftEntity, account.rightEntity] : [account.rightEntity, account.leftEntity];
  return ethers.solidityPacked(['bytes32', 'bytes32'], [first, second]);
}

/**
 * Create dispute proof hash with explicit nonce.
 * Used for nonce+1 pre-signing during settlement: after a settlement is applied
 * on-chain, nonce is counter. Proofs signed at the old nonce
 * become invalid. Pre-signing at nonce+1 ensures valid dispute proofs exist
 * immediately after settlement.
 *
 * proofBodyHash is UNCHANGED by settlement (settlement modifies ondelta/collateral,
 * but proofBody only includes offdelta). So the same proofBodyHash can be re-signed
 * at the new nonce.
 */
export function createDisputeProofHashWithNonce(
  account: DisputeHashState,
  proofBodyHash: string,
  domain: DepositoryHankoDomain,
  nonce: number,
  proposerIsLeft: boolean,
): string {
  const chKey = getCanonicalAccountKey(account);
  const watchSeed = normalizeAccountWatchSeed(account.watchSeed, 'DISPUTE_MESSAGE');
  return hashDisputeProofHankoPayload(domain, chKey, nonce, proposerIsLeft, proofBodyHash, watchSeed);
}

/**
 * Create settlement hash for bilateral signature with explicit nonce
 * Matches Account.sol CooperativeUpdate encoding
 * @param nonce The on-chain nonce for cooperative settlement
 *
 * Both chain ID and Depository address are required. Deterministic deployments
 * can reuse an address across chains, so either value alone is not a domain.
 */
export function createSettlementHashWithNonce(
  account: SettlementHashState,
  diffs: Array<{
    tokenId: number;
    leftDiff: bigint;
    rightDiff: bigint;
    collateralDiff: bigint;
    ondeltaDiff: bigint;
  }>,
  forgiveDebts: readonly { leftIsDebtor: boolean; tokenId: number | bigint; debtIndex: number | bigint; createdSeq: number | bigint }[],
  domain: DepositoryHankoDomain,
  nonce: number,
): string {
  // Every movement is sign + uint256 magnitude. The accumulated allocation
  // is wider and is validated independently when the proof is built.
  for (const diff of diffs) {
    assertSignedAmount(diff.leftDiff, `SETTLEMENT_LEFT_DIFF:token=${diff.tokenId}`);
    assertSignedAmount(diff.rightDiff, `SETTLEMENT_RIGHT_DIFF:token=${diff.tokenId}`);
    assertSignedAmount(diff.collateralDiff, `SETTLEMENT_COLLATERAL_DIFF:token=${diff.tokenId}`);
    assertSignedAmount(diff.ondeltaDiff, `SETTLEMENT_ONDELTA_DIFF:token=${diff.tokenId}`);
  }
  // Account key is canonical (left:right)
  const accountKey = ethers.solidityPacked(['bytes32', 'bytes32'], [account.leftEntity, account.rightEntity]);

  // Match Account.sol CooperativeUpdate encoding exactly:
  // abi.encode(MessageType.CooperativeUpdate, block.chainid, address(this),
  //   acct_key, s.nonce, s.diffs, s.forgiveDebts)
  return hashCooperativeUpdateHankoPayload(domain, accountKey, nonce, diffs, forgiveDebts);
}
