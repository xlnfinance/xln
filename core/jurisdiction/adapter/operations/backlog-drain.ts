import { type EntityInput, type EntityReplica } from '../../../entity/types';
import { type RuntimeReplica } from '../../../runtime/types';
import { type EntityTx } from '../../../types/entity-tx';
import type { JAdapter } from '../types';
import { safeStringify } from '../../../protocol/serialization';
import { sleep } from '../../../support/boundary-guards';
import { getLiveJAdapterEntries } from '../../../runtime/j-submit/live-jadapters';
import { isTransientRpcUnavailableError } from '../rpc-public';

import {
  J_WATCHER_DRAIN_STALL_TIMEOUT_MS,
  getJWatcherDrainStatus,
  getJWatcherDrainProgressKey,
  observeJWatcherDrainProgress,
  type JWatcherDrainProgress,
  isJWatcherDrainComplete,
  needsJWatcherPoll,
  relevantReplicas,
  requireSafeBlock,
  requireWatcherReplica,
  type CapturedJWatcherTarget,
  type JWatcherDrainStatus,
} from './backlog-drain-status';

const J_WATCHER_DRAIN_RETRY_DELAY_MS = 100;

type ProcessRuntimeFrame = (env: RuntimeReplica, inputs?: EntityInput[]) => Promise<RuntimeReplica>;

const getUniqueWatcherAdapters = (env: RuntimeReplica): JAdapter[] => {
  const adapters = new Set<JAdapter>();
  for (const { adapter } of getLiveJAdapterEntries(env)) {
    adapters.add(adapter);
  }
  return [...adapters];
};

/** The start reads each head once, outside the watcher's own retries: one HTTP 429 here must not end the process. */
const readChainHead = async (read: () => Promise<number>): Promise<number> => {
  const deadline = performance.now() + J_WATCHER_DRAIN_STALL_TIMEOUT_MS;
  for (let delayMs = J_WATCHER_DRAIN_RETRY_DELAY_MS; ; delayMs = Math.min(delayMs * 2, 5_000)) {
    try {
      return await read();
    } catch (error) {
      if (!isTransientRpcUnavailableError(error)) throw error;
      if (performance.now() + delayMs >= deadline) throw error;
      await sleep(delayMs);
    }
  }
};

const captureTrustedJWatcherTargets = async (
  env: RuntimeReplica,
  adapters: readonly JAdapter[],
): Promise<CapturedJWatcherTarget[]> => {
  const targets: CapturedJWatcherTarget[] = [];
  for (const adapter of adapters) {
    if (
      !adapter.pollNow ||
      !adapter.getCurrentBlockNumber ||
      !adapter.getFinalityDepth ||
      !adapter.getWatcherScanProgress
    ) {
      throw new Error(`J_WATCHER_DRAIN_API_MISSING:${adapter.chainId}:${adapter.addresses.depository}`);
    }
    const chainHead = requireSafeBlock(await readChainHead(adapter.getCurrentBlockNumber.bind(adapter)), 'J_WATCHER_CHAIN_HEAD_INVALID');
    const finalityDepth = requireSafeBlock(adapter.getFinalityDepth(), 'J_WATCHER_FINALITY_DEPTH_INVALID');
    // Validate the trusted stack selector now, but never retain the mutable
    // JReplica object. Atomic frame publication replaces canonical replicas.
    requireWatcherReplica(env, adapter);
    targets.push({
      adapter,
      targetBlock: Math.max(0, chainHead - finalityDepth),
    });
  }
  return targets;
};

const jTxSummary = (tx: EntityTx): unknown => ({
  baseHeight: Number((tx.data as { baseHeight?: number }).baseHeight ?? 0),
  scannedThroughHeight: Number((tx.data as { scannedThroughHeight?: number }).scannedThroughHeight ?? 0),
  rangeHash: String((tx.data as { rangeHash?: string }).rangeHash ?? ''),
});

const jInputSummary = (input: EntityInput): unknown => ({
  entityId: input.entityId,
  signerId: input.signerId,
  txs: (input.entityTxs ?? []).filter((tx) => tx.type === 'j_event').map(jTxSummary),
  jPrefixAttestations: input.jPrefixAttestations ?? new Map(),
  proposalHash: input.proposedFrame?.hash ?? '',
  proposalSignatures: input.proposedFrame?.collectedSigs ?? new Map(),
  proposalHankos: input.proposedFrame?.hankos ?? [],
  hashPrecommitFrame: input.hashPrecommitFrame ?? null,
  hashPrecommits: input.hashPrecommits ?? new Map(),
  leaderTimeoutVote: input.leaderTimeoutVote
    ? {
        voterId: input.leaderTimeoutVote.voterId,
        signature: input.leaderTimeoutVote.signature,
        preparedFrameHash: input.leaderTimeoutVote.preparedFrame?.hash ?? '',
      }
    : null,
});

const replicaConsensusSummary = (key: string, replica: EntityReplica): unknown => ({
  key,
  mempool: replica.mempool.filter((tx) => tx.type === 'j_event').map(jTxSummary),
  jPrefixRound: replica.jPrefixRound ?? null,
  proposalHash: replica.proposal?.hash ?? '',
  proposalSignatures: replica.proposal?.collectedSigs ?? new Map(),
  proposalHankos: replica.proposal?.hankos ?? [],
  lockedFrameHash: replica.lockedFrame?.hash ?? '',
  lockedFrameSignatures: replica.lockedFrame?.collectedSigs ?? new Map(),
  validatorFrameHash: replica.candidate?.frameHash ?? '',
  leaderVotes: replica.leaderVotes ?? new Map(),
  pendingLeaderCertificate: replica.pendingLeaderCertificate ?? null,
  lastConsensusProgressAt: replica.lastConsensusProgressAt ?? null,
});

const getDrainFingerprint = (
  env: RuntimeReplica,
  targets: CapturedJWatcherTarget[],
  statuses: JWatcherDrainStatus[],
): string => safeStringify({
  statuses: statuses.map(getJWatcherDrainProgressKey),
  queuedJInputs: (env.runtimeMempool?.entityInputs ?? [])
    .filter((input) =>
      input.entityTxs?.some((tx) => tx.type === 'j_event') ||
      input.proposedFrame ||
      (input.jPrefixAttestations?.size ?? 0) > 0
    )
    .map(jInputSummary),
  mempoolInputs: (env.runtimeMempool?.entityInputs ?? []).map(jInputSummary),
  pendingNetworkOutputs: (env.pendingNetworkOutputs ?? []).map(jInputSummary),
  consensus: targets.flatMap((target) => relevantReplicas(env, requireWatcherReplica(env, target.adapter))
    .map(([key, replica]) => replicaConsensusSummary(key, replica))),
});

const pollCapturedTargets = async (
  targets: CapturedJWatcherTarget[],
  statuses: JWatcherDrainStatus[],
): Promise<void> => {
  for (const [index, target] of targets.entries()) {
    const status = statuses[index];
    if (!status || !needsJWatcherPoll(status)) continue;
    const pollNow = target.adapter.pollNow;
    if (!pollNow) throw new Error(`J_WATCHER_DRAIN_API_LOST:${target.adapter.chainId}`);
    await pollNow.call(target.adapter);
  }
};

export const drainJWatcherBacklog = async (
  env: RuntimeReplica,
  processFrame: ProcessRuntimeFrame,
  adapters: readonly JAdapter[] = getUniqueWatcherAdapters(env),
): Promise<JWatcherDrainStatus[]> => {
  const targets = await captureTrustedJWatcherTargets(env, adapters);
  if (targets.length === 0) {
    if ((env.runtimeMempool?.entityInputs.length ?? 0) > 0) await processFrame(env);
    return [];
  }

  let progress: JWatcherDrainProgress | null = null;
  while (true) {
    const statuses = targets.map((target) => getJWatcherDrainStatus(env, target));
    if (statuses.every(isJWatcherDrainComplete)) return statuses;
    const fingerprint = getDrainFingerprint(env, targets, statuses);
    progress = observeJWatcherDrainProgress(progress, fingerprint, performance.now());
    if (progress.retrying) {
      // RPC watchers intentionally absorb transient read races. Avoid a hot
      // loop while the same bounded target is retried, but retain a hard stall
      // deadline so a lost watcher cannot hide behind that retry policy.
      await sleep(J_WATCHER_DRAIN_RETRY_DELAY_MS);
    }
    // Freeze the captured target while Entity consensus finalizes it. Polling
    // a continuously advancing chain here creates a moving target: every slow
    // quorum frame observes a newer empty suffix and the drain never returns.
    await pollCapturedTargets(targets, statuses);
    await processFrame(env);
  }
};

/**
 * A payment with a lock takes its deadline from the newest block that this wallet has read. A wallet that was closed, or
 * slept with its laptop, would sign one that is over for the hub, which sends the money back as `deadline_unsafe`.
 *
 * For a Runtime whose loop is running. That loop stays the only writer of frames: this only polls the watcher, which
 * joins a poll that is under way, and waits. Other networks are not asked, so a dead one holds back no payment here.
 */
export const readChainBeforePaying = async (
  env: RuntimeReplica,
  jurisdiction: string,
  { unlessReadWithinMs = 0 }: { unlessReadWithinMs?: number } = {},
): Promise<void> => {
  const adapter = env.infrastructure?.liveJAdapters?.get(jurisdiction);
  if (!adapter) return;
  // The wall clock goes on while a computer sleeps.
  const readAtMs = adapter.getHeadMovedAtMs?.() ?? 0;
  if (Date.now() - readAtMs < unlessReadWithinMs) return;
  const runningLoop: ProcessRuntimeFrame = async current => {
    await sleep(J_WATCHER_DRAIN_RETRY_DELAY_MS / 4);
    return current;
  };
  await drainJWatcherBacklog(env, runningLoop, [adapter]);
};
