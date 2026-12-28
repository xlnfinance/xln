import { exclusiveUnixMsBigIntToUnixS } from '../units';
import { Packr } from 'msgpackr/pack';
import { ethers } from 'ethers';
import { LIMITS } from '../../config/constants';
import type {
  AccountLendingCovenant, AccountReplica, AccountState, Delta, HtlcLock, PullCommitment, SwapOffer,
} from '../../types/account.js';
import {
  BATCH_ABI,
  PROOF_BODY_ABI,
  type ProofBodyResult,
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
import type { ProofBodyStruct } from '../../../jurisdictions/typechain-types/Depository.sol/Depository';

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

const requireContractAddress = (label: string, address: string | null | undefined): string => {
  if (typeof address !== 'string' || !ethers.isAddress(address) || address === ZERO_ADDRESS) {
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

/** The signed offdelta change one clause item may cause on one delta; positive is what the right side may lose. */
type Movement = readonly [deltaIndex: number, change: bigint];
type AllowanceBounds = Map<number, { leftAllowance: bigint; rightAllowance: bigint }>;
type ProofState = Pick<AccountReplica, 'state'>['state'];
type DeltaIndex = ReadonlyMap<number, number>;

const addMovement = (bounds: AllowanceBounds, [deltaIndex, change]: Movement): void => {
  if (change === 0n) return;
  const entry = bounds.get(deltaIndex) ?? { rightAllowance: 0n, leftAllowance: 0n };
  if (change > 0n) entry.leftAllowance += change;
  else entry.rightAllowance -= change;
  bounds.set(deltaIndex, entry);
};

const movementFits = (bounds: AllowanceBounds, [deltaIndex, change]: Movement): boolean => {
  const entry = bounds.get(deltaIndex);
  return change > 0n
    ? (entry?.leftAllowance ?? 0n) + change <= UINT256_MAX
    : (entry?.rightAllowance ?? 0n) - change <= UINT256_MAX;
};

const EMPTY_BATCH: RuntimeBatch = { payments: [], swaps: [], pulls: [], loans: [] };
const EMPTY_BATCH_HEX_LENGTH = 2 + 9 * 64;

/** How one kind of obligation becomes clause items of the signed proof. */
type ProofItemKind<Row, Item> = {
  /** ABI size of one item, in words. */
  words: number;
  rows(state: ProofState): Iterable<[string, Row]>;
  item(id: string, row: Row, deltaIndex: DeltaIndex): Item;
  movements(item: Item): readonly Movement[];
  batch(items: Item[]): RuntimeBatch;
};

type ProofBatch = { batch: RuntimeBatch; bounds: AllowanceBounds };

const proofItems = <Row, Item>(kind: ProofItemKind<Row, Item>) => {
  let maxItems = 0;
  while (storageAtomBytes('0x'.padEnd(EMPTY_BATCH_HEX_LENGTH + (maxItems + 1) * kind.words * 64, '0')) < MAX_ACCOUNT_DISPUTE_PROOF_ATOM_BYTES) {
    maxItems += 1;
  }
  const batches = (state: ProofState, deltaIndex: DeltaIndex): ProofBatch[] => {
    const chunks: { items: Item[]; bounds: AllowanceBounds }[] = [];
    for (const [id, row] of sortTransformerEntries(kind.rows(state))) {
      const item = kind.item(id, row, deltaIndex);
      const movements = kind.movements(item);
      const fits = (bounds: AllowanceBounds): boolean => movements.every(movement => movementFits(bounds, movement));
      let chunk = chunks.at(-1);
      if (!chunk || chunk.items.length >= maxItems || !fits(chunk.bounds)) {
        chunk = { items: [], bounds: new Map() };
        if (!fits(chunk.bounds)) {
          throw new AccountDisputeProofBudgetError(storageAtomBytes(encodeBatch(kind.batch([item]))), chunks.length);
        }
        chunks.push(chunk);
      }
      chunk.items.push(item);
      for (const movement of movements) addMovement(chunk.bounds, movement);
    }
    return chunks.map(({ items, bounds }) => ({ batch: kind.batch(items), bounds }));
  };
  /** Exact counts, without sorting or ABI encoding while the total movement stays within uint256. */
  const count = (state: ProofState, deltaIndex: DeltaIndex): { items: number; batches: number } => {
    let items = 0;
    let left = 0n;
    let right = 0n;
    for (const [id, row] of kind.rows(state)) {
      items += 1;
      for (const [, change] of kind.movements(kind.item(id, row, deltaIndex))) {
        if (change > 0n) left += change;
        else right -= change;
      }
    }
    const fits = left <= UINT256_MAX && right <= UINT256_MAX;
    return { items, batches: fits ? Math.ceil(items / maxItems) : batches(state, deltaIndex).length };
  };
  return { batches, count };
};

const paymentItems = proofItems<HtlcLock, RuntimePayment>({
  words: 5,
  rows: state => state.locks,
  item: (lockId, lock, deltaIndex) => {
    const revealedUntilTimestamp = exclusiveUnixMsBigIntToUnixS(lock.timelock, `HTLC_LOCK_INVALID_TIMELOCK:${lockId}`);
    return {
      deltaIndex: requireProofDeltaIndex(deltaIndex, lock.tokenId, `PROOF_BODY_LOCK_TOKEN_MISSING:${lockId}:${lock.tokenId}`),
      amount: deriveTransferOffdeltaChange(lock.senderIsLeft, lock.amount),
      revealedUntilTimestamp,
      hash: lock.hashlock,
    };
  },
  movements: payment => [[payment.deltaIndex, payment.amount]],
  batch: payments => ({ ...EMPTY_BATCH, payments }),
});

const swapItems = proofItems<SwapOffer, RuntimeSwap>({
  words: 5,
  rows: state => state.swapOffers,
  item: (offerId, offer, deltaIndex) => {
    const missing = `PROOF_BODY_SWAP_TOKEN_MISSING:${offerId}:give=${offer.giveTokenId}:want=${offer.wantTokenId}`;
    return {
      flags:
        (offer.makerIsLeft ? 1 : 0) |
        (offer.timeInForce === 2 ? 2 : 0) |
        (deriveSide(offer.giveTokenId, offer.wantTokenId) === 1 ? 4 : 0),
      addDeltaIndex: requireProofDeltaIndex(deltaIndex, offer.giveTokenId, missing),
      addAmount: offer.giveAmount,
      subDeltaIndex: requireProofDeltaIndex(deltaIndex, offer.wantTokenId, missing),
      subAmount: offer.wantAmount,
    };
  },
  movements: swap => {
    const change = deriveSwapOffdeltaChanges((swap.flags & 1) !== 0, swap.addAmount, swap.subAmount);
    return [[swap.addDeltaIndex, change.give], [swap.subDeltaIndex, change.want]];
  },
  batch: swaps => ({ ...EMPTY_BATCH, swaps }),
});

const pullItems = proofItems<PullCommitment, RuntimePull>({
  words: 6,
  rows: state => state.pulls ?? [],
  item: (pullId, pull, deltaIndex) => ({
    deltaIndex: requireProofDeltaIndex(deltaIndex, pull.tokenId, `PROOF_BODY_PULL_TOKEN_MISSING:${pullId}:${pull.tokenId}`),
    amount: pull.amount,
    isSource: pull.crossJurisdiction.leg === 'source',
    fullHash: pull.fullHash,
    partialRoot: pull.partialRoot,
  }),
  movements: pull => [[pull.deltaIndex, pull.amount]],
  batch: pulls => ({ ...EMPTY_BATCH, pulls }),
});

const loanItems = proofItems<AccountLendingCovenant, RuntimeTermLoan>({
  words: 10,
  *rows(state) {
    for (const [id, claim] of state.subcontracts ?? []) if ('kind' in claim) yield [id, claim];
  },
  item: (id, claim, deltaIndex) => {
    assertLendingCovenant(claim);
    return {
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
    };
  },
  movements: loan => {
    const maximum = lendingMaximumAmount(loan);
    return [[loan.deltaIndex, loan.creditorIsLeft ? maximum : -maximum]];
  },
  batch: loans => ({ ...EMPTY_BATCH, loans }),
});

const buildProofBatches = (state: ProofState, deltaIndex: DeltaIndex): ProofBatch[] =>
  [paymentItems, swapItems, pullItems, loanItems].flatMap(kind => kind.batches(state, deltaIndex));

/** One ephemeral ordered plan owns both signed clauses and positional arguments. */
export const buildCanonicalProofBatches = (
  account: Pick<AccountReplica, 'state'>,
  deltaIndex: DeltaIndex = buildProofDeltaIndex(account).byTokenId,
): RuntimeBatch[] => buildProofBatches(account.state, deltaIndex).map(({ batch }) => batch);

export type CanonicalProofFootprint = Readonly<{
  sameJSwaps: number;
  savings: number;
  batches: number;
  hasOpaqueSubcontract: boolean;
}>;

/** Exact canonical batch count and condition counts of the proof this state would sign. */
export const summarizeCanonicalProofFootprint = (state: AccountState): CanonicalProofFootprint => {
  for (const claim of state.subcontracts?.values() ?? []) {
    if (!('kind' in claim)) return { sameJSwaps: 0, savings: 0, batches: 0, hasOpaqueSubcontract: true };
  }
  const deltaIndex = buildProofDeltaIndex({ state }).byTokenId;
  const loans = loanItems.count(state, deltaIndex);
  const payments = paymentItems.count(state, deltaIndex);
  const swaps = swapItems.count(state, deltaIndex);
  const pulls = pullItems.count(state, deltaIndex);
  return {
    sameJSwaps: swaps.items,
    savings: loans.items,
    batches: payments.batches + swaps.batches + pulls.batches + loans.batches,
    hasOpaqueSubcontract: false,
  };
};

const buildProofTransformers = (
  account: AccountReplica,
  deltaIndex: DeltaIndex,
  clauseEvaluatorAddress: string,
): RuntimeTransformerClause[] => {
  // ClauseEvaluator executes clauses sequentially. The canonical order
  // payment→swap→pull→savings preserves every obligation and its order. Each
  // stock clause fits the exact storage atom and uint256 allowance domains;
  // chunking cannot alter its linear authorized movements. Argument generation
  // uses this same plan, including each swap chunk's counterparty-owned ratio
  // positions. Never interleave user subcontracts with this canonical prefix.
  const stockClauses = buildProofBatches(account.state, deltaIndex).map(({ batch, bounds }) => ({
    transformerAddress: requireContractAddress('clause_evaluator', clauseEvaluatorAddress),
    batch,
    allowances: [...bounds]
      .sort(([left], [right]) => left - right)
      .map(([index, allowance]) => ({ deltaIndex: index, ...allowance })),
  }));
  return [...stockClauses, ...buildSubcontractTransformers(account, deltaIndex.size, clauseEvaluatorAddress)];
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

/** The contract names three of the four lists in the singular; everything else keeps its Runtime name and value. */
const encodeBatch = ({ payments, swaps, pulls, loans }: RuntimeBatch): string => encodeAbi(DELTA_BATCH_SCHEMA, {
  payment: payments.map(payment => ({ ...payment, amount: encodeSignedAmount(payment.amount) })),
  swap: swaps,
  pull: pulls.map(pull => ({ ...pull, amount: encodeSignedAmount(pull.amount) })),
  loans,
});

function runtimeToProofBodyStruct(runtime: RuntimeProofBody): ProofBodyStruct {
  const transformers = runtime.transformers.map(clause => ({
    transformerAddress: clause.transformerAddress,
    encodedBatch: 'encodedBatch' in clause ? clause.encodedBatch : encodeBatch(clause.batch),
    allowances: clause.allowances.map(allowance => ({ ...allowance, deltaIndex: BigInt(allowance.deltaIndex) })),
  }));

  return {
    watchSeed: runtime.watchSeed,
    leftResponseSeconds: runtime.leftResponseSeconds,
    rightResponseSeconds: runtime.rightResponseSeconds,
    offdeltas: runtime.offdeltas.map(encodeInt512),
    tokenIds: runtime.tokenIds.map(id => BigInt(id)),
    transformers,
  };
}

function getCanonicalAccountKey({ leftEntity, rightEntity }: DisputeHashState): string {
  const ordered = leftEntity.toLowerCase() < rightEntity.toLowerCase() ? [leftEntity, rightEntity] : [rightEntity, leftEntity];
  return ethers.solidityPacked(['bytes32', 'bytes32'], ordered);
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
