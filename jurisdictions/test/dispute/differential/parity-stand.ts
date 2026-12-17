/**
 * Shared stand for the TS == Solidity dispute differential suites.
 *
 * Every chain write goes through production TS encoders: `prepareSignedBatch`
 * (core/hanko/batch.ts: encodeJBatch + batch Hanko digest + 65-byte compaction)
 * into the compiled Depository.processBatch. Inner dispute proofs are full Hanko
 * envelopes from the production codec (`encodeSignedHanko`), the same wire shape
 * Account consensus exchanges and later submits. Only fixture setup (token
 * listing, dev mint) uses the existing jurisdiction test helpers.
 */
import hre from 'hardhat';
import { Wallet } from 'ethers';
import { Court__factory, Depository__factory, EntityRegistry__factory, type Depository, type EntityRegistry } from '../../../typechain-types/index.js';
import type { Interface } from 'ethers';
import { prepareSignedBatch } from '../../../../core/hanko/batch.ts';
import { encodeSignedHanko } from '../../../../core/hanko/codec.ts';
import { hashHankoBoardClaim, resolveHankoBoardDelays } from '../../../../core/hanko/claims.ts';
import { lazySingleSignerEntityId } from '../../../../core/hanko/short.ts';
import { createEmptyBatch, type JBatch } from '../../../../core/jurisdiction/machine/batch/index.ts';
import { createEmptyAccountJClaimAccumulator } from '../../../../core/account/j-claims/j-claim-accumulator.ts';
import { isLeftEntity } from '../../../../core/protocol/identity/entity-id.ts';
import type { AccountReplica, Delta } from '../../../../core/types/account.ts';
import type { HankoHex, HankoString } from '../../../../core/types/hanko.ts';
import { deployDepositoryStack, deployEntityRegistry, listReserveTokensThrough } from '../../helpers/hanko.ts';

const { ethers, networkHelpers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();

export type Actor = { readonly entityId: string; readonly privateKeys: readonly string[]; nonce: bigint };
export type Stand = Readonly<{
  depository: Depository;
  entityRegistry: EntityRegistry;
  domain: Readonly<{ chainId: bigint; depositoryAddress: string }>;
  clauseEvaluator: string;
  errorInterfaces: readonly Interface[];
  funder: Actor;
}>;
export type ChainVerdict = Readonly<
  | { accepted: true; blockTimestamp: number; eventNames: readonly string[] }
  | { accepted: false; error: string }
>;
/** Verdict as one comparable token: 'accepted' or the decoded revert name. */
export const verdictName = (verdict: ChainVerdict): string => (verdict.accepted ? 'accepted' : verdict.error);

const keyFor = (label: string, index: number): string =>
  ethers.keccak256(abi.encode(['string', 'uint256'], [`xln:t4-parity:${label}`, index]));

/** 1-of-1 lazy entity: id = keccak256(abi.encode(Board{1,[addr],[1],0,0,0})). */
export const singleSignerActor = (label: string, index = 0): Actor => {
  const privateKey = keyFor(label, index);
  return { entityId: lazySingleSignerEntityId(new Wallet(privateKey).address), privateKeys: [privateKey], nonce: 0n };
};

/** M-of-N lazy entity over fresh EOAs, members in the given order. */
export const quorumActor = (label: string, members: number, threshold: bigint): Actor & { claim: QuorumClaim } => {
  const privateKeys = Array.from({ length: members }, (_, index) => keyFor(label, index));
  const memberIds = privateKeys.map(key => ethers.zeroPadValue(new Wallet(key).address, 32).toLowerCase() as HankoHex);
  const delays = resolveHankoBoardDelays();
  const entityId = hashHankoBoardClaim({
    entityId: ethers.ZeroHash as HankoHex,
    members: memberIds.map(entity => ({ entityId: entity, weight: 1n })),
    threshold,
    delays,
  });
  return { entityId, privateKeys, nonce: 0n, claim: { entityId, memberIds, threshold } };
};
export type QuorumClaim = Readonly<{ entityId: HankoHex; memberIds: readonly HankoHex[]; threshold: bigint }>;

/** Order two actors the way production does (core/protocol/identity/entity-id.ts isLeftEntity). */
export const orderPair = (a: Actor, b: Actor): readonly [Actor, Actor] =>
  isLeftEntity(a.entityId, b.entityId) ? [a, b] : [b, a];

export const deployParityStand = async (): Promise<Stand> => {
  const [deployer] = await ethers.getSigners();
  const provider = await deployEntityRegistry(deployer!.address);
  const stack = await deployDepositoryStack(await provider.getAddress());
  const depository = Depository__factory.connect(await stack.depository.getAddress(), deployer);
  const entityRegistry = EntityRegistry__factory.connect(await provider.getAddress(), deployer);
  return {
    depository,
    entityRegistry,
    domain: { chainId: (await ethers.provider.getNetwork()).chainId, depositoryAddress: await depository.getAddress() },
    clauseEvaluator: await stack.clauseEvaluator.getAddress(),
    errorInterfaces: [depository.interface, Court__factory.createInterface(), entityRegistry.interface],
    funder: singleSignerActor('funder'),
  };
};

const revertData = (error: unknown): string | null => {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | null => {
    if (!value || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record['data'] === 'string' && /^0x[0-9a-f]*$/i.test(record['data'])) return record['data'];
    for (const key of ['error', 'info', 'cause', 'data']) {
      const found = visit(record[key]);
      if (found) return found;
    }
    return null;
  };
  return visit(error);
};

/** Decode a revert into the contract's custom-error name (E2, E4, ...) or the raw selector. */
export const decodeRevert = (stand: Stand, error: unknown): string => {
  const data = revertData(error);
  if (data === null) return `UNDECODED:${error instanceof Error ? error.message.slice(0, 120) : String(error)}`;
  if (data === '0x') return 'EMPTY_REVERT';
  for (const iface of stand.errorInterfaces) {
    const parsed = iface.parseError(data);
    if (parsed) return parsed.name;
  }
  return `SELECTOR:${data.slice(0, 10)}`;
};

/**
 * Submit one JBatch as `actor` through the production signing path. The actor
 * nonce advances only on a mined success, so a rejected attempt can be retried.
 */
export const submitBatch = async (stand: Stand, actor: Actor, batch: JBatch): Promise<ChainVerdict> => {
  const privateKey = actor.privateKeys[0];
  if (actor.privateKeys.length !== 1 || !privateKey) throw new Error(`PARITY_SUBMITTER_NOT_SINGLE_SIGNER:${actor.entityId}`);
  const prepared = prepareSignedBatch(
    batch, actor.entityId, privateKey, stand.domain.chainId, stand.domain.depositoryAddress, actor.nonce,
  );
  let receipt;
  try {
    receipt = await (await stand.depository.processBatch(actor.entityId, prepared.encodedBatch, prepared.hankoData, prepared.nextNonce)).wait();
  } catch (error) {
    return { accepted: false, error: decodeRevert(stand, error) };
  }
  if (!receipt || receipt.status !== 1) return { accepted: false, error: 'RECEIPT_STATUS_0' };
  actor.nonce = prepared.nextNonce;
  const block = await receipt.getBlock();
  const eventNames = receipt.logs.flatMap(log => {
    for (const iface of stand.errorInterfaces) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed) return [parsed.name];
      } catch {
        // Not this ABI's event; try the next interface.
      }
    }
    return [];
  });
  return { accepted: true, blockTimestamp: block.timestamp, eventNames };
};

/**
 * Pin the next block to `timestamp` and submit. Rejected batches are rejected
 * at gas estimation on the pending block, so the pending block must already
 * carry `timestamp`; accepted ones must be mined at exactly that second.
 */
export const submitBatchAt = async (stand: Stand, actor: Actor, batch: JBatch, timestamp: bigint | number): Promise<ChainVerdict> => {
  await networkHelpers.time.setNextBlockTimestamp(timestamp);
  const pending = await ethers.provider.send('eth_getBlockByNumber', ['pending', false]) as { timestamp: string };
  if (BigInt(pending.timestamp) !== BigInt(timestamp)) {
    throw new Error(`PARITY_PENDING_TIMESTAMP_NOT_PINNED:${BigInt(pending.timestamp)}!=${timestamp}`);
  }
  const verdict = await submitBatch(stand, actor, batch);
  if (verdict.accepted && BigInt(verdict.blockTimestamp) !== BigInt(timestamp)) {
    throw new Error(`PARITY_MINED_TIMESTAMP_DRIFT:${verdict.blockTimestamp}!=${timestamp}`);
  }
  return verdict;
};

export const batchWith = (patch: Partial<JBatch>): JBatch => ({ ...createEmptyBatch(), ...patch });

/** Full single-signer envelope (not compacted): the wire shape of Account dispute proofs. */
export const signFullSingleSigner = (actor: Actor, digest: string): HankoString => {
  const privateKey = actor.privateKeys[0];
  if (actor.privateKeys.length !== 1 || !privateKey) throw new Error(`PARITY_SIGNER_NOT_SINGLE:${actor.entityId}`);
  return encodeSignedHanko({
    digest,
    privateKeys: [ethers.getBytes(privateKey)],
    placeholders: [],
    claims: [{ entityId: actor.entityId as HankoHex, entityIndexes: [0n], weights: [1n], threshold: 1n, ...resolveHankoBoardDelays() }],
  });
};

/**
 * Quorum envelope for a lazy M-of-N entity: `signers` sign (packed in member
 * order), every other member is a placeholder. Mirrors buildQuorumHanko's
 * index layout without its runtime/board-binding preconditions, so an
 * under-quorum proof can be constructed as a counterexample.
 */
export const signQuorum = (actor: Actor & { claim: QuorumClaim }, digest: string, signers: readonly number[]): HankoString => {
  const signing = actor.claim.memberIds.map((_, index) => index).filter(index => signers.includes(index));
  const absent = actor.claim.memberIds.map((_, index) => index).filter(index => !signers.includes(index));
  const placeholders = absent.map(index => actor.claim.memberIds[index]!);
  const entityIndexes = actor.claim.memberIds.map((_, index) => {
    const placeholderIndex = absent.indexOf(index);
    return BigInt(placeholderIndex >= 0 ? placeholderIndex : placeholders.length + signing.indexOf(index));
  });
  return encodeSignedHanko({
    digest,
    privateKeys: signing.map(index => ethers.getBytes(actor.privateKeys[index]!)),
    placeholders,
    claims: [{
      entityId: actor.claim.entityId,
      entityIndexes,
      weights: actor.claim.memberIds.map(() => 1n),
      threshold: actor.claim.threshold,
      ...resolveHankoBoardDelays(),
    }],
  });
};

export type ResponseSeconds = Readonly<{ left: number; right: number }>;

/** Minimal AccountReplica carrying exactly the fields production proof and Hanko code reads. */
export const parityAccount = (
  left: Actor,
  right: Actor,
  domain: Stand['domain'],
  watchSeed: string,
  deltas: readonly Delta[],
  response: ResponseSeconds,
  jNonce = 0,
): AccountReplica => ({
  state: {
    leftEntity: left.entityId,
    rightEntity: right.entityId,
    domain: { chainId: Number(domain.chainId), depositoryAddress: domain.depositoryAddress },
    watchSeed,
    deltas: new Map(deltas.map(delta => [delta.tokenId, delta])),
    locks: new Map(),
    swapOffers: new Map(),
    requestedRebalance: new Map(),
    requestedRebalanceFeeState: new Map(),
    leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
    rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: response.left, rightResponseSeconds: response.right },
    jNonce,
  },
  status: 'active',
  mempool: [],
  currentFrame: { height: 0, timestamp: 0, jHeight: 0, accountTxs: [], prevFrameHash: '', deltas: [], stateHash: '', byLeft: true },
  currentHeight: 0,
  pendingSignatures: [],
  rollbackCount: 0,
  proofHeader: { fromEntity: left.entityId, toEntity: right.entityId, nextProofNonce: 0 },
  proofBody: { tokenIds: [], deltas: [] },
  pendingWithdrawals: new Map(),
  shadow: { rebalance: { policy: new Map(), submittedAtByToken: new Map() } },
} as unknown as AccountReplica);

export const zeroDelta = (tokenId: number, patch: Partial<Delta> = {}): Delta => ({
  tokenId,
  collateral: 0n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: 0n,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
  ...patch,
});

/**
 * Fund one account per token: dev-mint `collateral` to the funder, then one
 * production batch of R2C deposits. A left-receiver R2C adds to ondelta, a
 * right-receiver R2C adds collateral only (Depository.reserveToCollateral).
 */
export const fundAccount = async (
  stand: Stand,
  left: Actor,
  right: Actor,
  rows: readonly Readonly<{ tokenId: number; collateral: bigint; ondelta: bigint }>[],
): Promise<void> => {
  await listReserveTokensThrough(stand.depository, Math.max(...rows.map(row => row.tokenId)));
  const reserveToCollateral: JBatch['reserveToCollateral'] = [];
  for (const row of rows) {
    if (row.ondelta < 0n || row.ondelta > row.collateral) throw new Error(`PARITY_FUNDING_RANGE:${row.tokenId}`);
    if (row.collateral === 0n) continue;
    await (await stand.depository.mintToReserve(stand.funder.entityId, row.tokenId, row.collateral)).wait();
    if (row.ondelta > 0n) {
      reserveToCollateral.push({ tokenId: row.tokenId, receivingEntity: left.entityId, pairs: [{ entity: right.entityId, amount: row.ondelta }] });
    }
    if (row.collateral > row.ondelta) {
      reserveToCollateral.push({ tokenId: row.tokenId, receivingEntity: right.entityId, pairs: [{ entity: left.entityId, amount: row.collateral - row.ondelta }] });
    }
  }
  for (let start = 0; start < reserveToCollateral.length; start += 50) {
    const verdict = await submitBatch(stand, stand.funder, batchWith({ reserveToCollateral: reserveToCollateral.slice(start, start + 50) }));
    if (!verdict.accepted) throw new Error(`PARITY_FUNDING_FAILED:${verdict.error}`);
  }
};
