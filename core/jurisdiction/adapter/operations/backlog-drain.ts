import { type EntityInput, type EntityReplica } from '../../../entity/types';
import { type RuntimeReplica } from '../../../runtime/types';
import { type EntityTx } from '../../../types/entity-tx';
import type { JAdapter } from '../types';
import { safeStringify } from '../../../protocol/serialization';
import { scheduler } from 'node:timers/promises';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import { getLiveJAdapterEntries } from '../../../runtime/j-submit/live-jadapters';
import { rpcLog, isTransientRpcUnavailableError } from '../rpc-public';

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
const J_WATCHER_DRAIN_PROGRESS_INTERVAL_MS = 10_000;

const logDrainProgress = (statuses: readonly JWatcherDrainStatus[], complete: boolean): void => {
  rpcLog.info('watcher.startup_progress', {
    complete,
    chains: statuses.map(({ chainId, targetBlock, committedCursor, authenticatedThrough }) => ({
      chainId, targetBlock, committedCursor, authenticatedThrough,
    })),
  });
};

const logFirstCompletedChains = (
  statuses: readonly JWatcherDrainStatus[], logged: Set<string>, elapsedMs: number,
): void => {
  for (const { chainId, depositoryAddress, targetBlock, committedCursor, authenticatedThrough, replicas } of statuses) {
    const stack = `${chainId}:${depositoryAddress}`;
    if (logged.has(stack)) continue;
    logged.add(stack);
    rpcLog.info('watcher.startup_chain_complete', {
      chainId, depositoryAddress, targetBlock, committedCursor, authenticatedThrough, elapsedMs,
      entityFinalizedThrough: replicas.length ? Math.min(...replicas.map(replica => replica.entityFinalizedThrough)) : null,
    });
  }
};

type ProcessRuntimeFrame = (env: RuntimeReplica, inputs?: EntityInput[]) => Promise<RuntimeReplica>;

const getUniqueWatcherAdapters = (env: RuntimeReplica): JAdapter[] => {
  const adapters = new Set<JAdapter>();
  for (const { adapter } of getLiveJAdapterEntries(env)) {
    adapters.add(adapter);
  }
  return [...adapters];
};

/** The start reads each head once, outside the watcher's own retries: one HTTP 429 here must not end the process. */
const readChainHead = async (read: () => Promise<number>, stop?: AbortSignal): Promise<number> => {
  const deadline = performance.now() + J_WATCHER_DRAIN_STALL_TIMEOUT_MS;
  for (let delayMs = J_WATCHER_DRAIN_RETRY_DELAY_MS; ; delayMs = Math.min(delayMs * 2, 5_000)) {
    try {
      return await read();
    } catch (error) {
      if (!isTransientRpcUnavailableError(error)) throw error;
      if (performance.now() + delayMs >= deadline) throw error;
      await scheduler.wait(delayMs, stop ? { signal: stop } : {});
    }
  }
};

const captureTrustedJWatcherTargets = async (
  env: RuntimeReplica, stop?: AbortSignal, hostedReplicaKeys?: ReadonlySet<string>,
): Promise<CapturedJWatcherTarget[]> => {
  const targets: CapturedJWatcherTarget[] = [];
  const unwatchedHostedReplicas = new Set(hostedReplicaKeys);
  for (const adapter of getUniqueWatcherAdapters(env)) {
    if (stop?.aborted) return [];
    // Validate the trusted stack selector without retaining the mutable JReplica.
    const watcherReplica = requireWatcherReplica(env, adapter);
    if (hostedReplicaKeys) {
      const watchedKeys = relevantReplicas(env, watcherReplica).filter(([key]) => hostedReplicaKeys.has(key));
      if (watchedKeys.length === 0) continue;
      for (const [key] of watchedKeys) unwatchedHostedReplicas.delete(key);
    }
    const readHead = adapter.mode === 'browservm' ? adapter.getCurrentBlockNumber : adapter.getWatcherCurrentBlockNumber;
    if (
      !adapter.pollNow ||
      !readHead ||
      !adapter.getFinalityDepth ||
      !adapter.getWatcherScanProgress
    ) {
      throw new Error(`J_WATCHER_DRAIN_API_MISSING:${adapter.chainId}:${adapter.addresses.depository}`);
    }
    const chainHead = requireSafeBlock(await readChainHead(() => readHead.call(adapter), stop), 'J_WATCHER_CHAIN_HEAD_INVALID');
    const finalityDepth = requireSafeBlock(adapter.getFinalityDepth(), 'J_WATCHER_FINALITY_DEPTH_INVALID');
    targets.push({
      adapter,
      targetBlock: Math.max(0, chainHead - finalityDepth),
    });
  }
  if (unwatchedHostedReplicas.size > 0) {
    throw new Error(`HOSTED_STARTUP_WATCHER_MISSING:${[...unwatchedHostedReplicas].join(',')}`);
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
  networkInbox: (env.networkInbox ?? []).map(jInputSummary),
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
    if (!status || status.awaitingHostedAnchor || !needsJWatcherPoll(status)) continue;
    const pollNow = target.adapter.pollNow;
    if (!pollNow) throw new Error(`J_WATCHER_DRAIN_API_LOST:${target.adapter.chainId}`);
    await pollNow.call(target.adapter);
  }
};

export const drainJWatcherBacklog = async (
  env: RuntimeReplica,
  processFrame: ProcessRuntimeFrame,
  stop?: AbortSignal,
  hostedReplicaKeys?: ReadonlySet<string>,
): Promise<JWatcherDrainStatus[]> => {
  const startedAt = performance.now();
  const targets = await captureTrustedJWatcherTargets(env, stop, hostedReplicaKeys).catch(error => {
    if (stop?.aborted) return [];
    throw error;
  });
  if (stop?.aborted) return [];
  if (targets.length === 0) {
    if ((env.runtimeMempool?.entityInputs.length ?? 0) > 0) await processFrame(env);
    return [];
  }

  let progress: JWatcherDrainProgress | null = null;
  let lastLoggedAt = -Infinity;
  const loggedCompleted = new Set<string>();
  while (!stop?.aborted) {
    const { statuses, complete, fingerprint, completedChains, sampledAt } = await withRuntimeCommittedRead(env, () => {
      const statuses = targets.map(target => getJWatcherDrainStatus(env, target));
      // The watcher reports authenticated progress when it enqueues a page.
      // Hosted startup must wait for that observation or rewind to reach WAL.
      const observedKeys = new Set<string>();
      if (hostedReplicaKeys) {
        for (const tx of env.runtimeMempool.runtimeTxs) {
          if (tx.type !== 'observeJRange' && tx.type !== 'rewindJHistory') continue;
          const replica = `${tx.data.entityId}:${tx.data.signerId}`;
          if (hostedReplicaKeys.has(replica)) observedKeys.add(replica);
        }
      }
      const observationQueued = observedKeys.size > 0;
      const complete = !observationQueued && statuses.every(isJWatcherDrainComplete);
      const completedChains = hostedReplicaKeys ? statuses.filter(status =>
        isJWatcherDrainComplete(status) && !status.replicas.some(replica => observedKeys.has(replica.key))) : [];
      const awaitingWallet = hostedReplicaKeys && !observationQueued && statuses.every(status =>
        status.awaitingHostedAnchor || (!needsJWatcherPoll(status) && status.replicas.every(replica =>
          !replica.pendingDueFinality || hostedReplicaKeys.has(replica.key))));
      return {
        statuses, complete, completedChains, sampledAt: performance.now(),
        fingerprint: complete || awaitingWallet ? null : getDrainFingerprint(env, targets, statuses),
      };
    });
    const now = performance.now();
    logFirstCompletedChains(completedChains, loggedCompleted, sampledAt - startedAt);
    if (complete || now - lastLoggedAt >= J_WATCHER_DRAIN_PROGRESS_INTERVAL_MS) {
      logDrainProgress(statuses, complete);
      lastLoggedAt = now;
    }
    if (complete) return statuses;
    // A verified first anchor or authenticated history can wait for MetaMask
    // without exhausting the RPC stall timer or opening command readiness.
    if (fingerprint === null) {
      progress = null;
      await scheduler.wait(J_WATCHER_DRAIN_RETRY_DELAY_MS);
      continue;
    }
    progress = observeJWatcherDrainProgress(progress, fingerprint, now);
    if (progress.retrying) {
      // RPC watchers intentionally absorb transient read races. Avoid a hot
      // loop while the same bounded target is retried, but retain a hard stall
      // deadline so a lost watcher cannot hide behind that retry policy.
      await scheduler.wait(J_WATCHER_DRAIN_RETRY_DELAY_MS);
    }
    // Freeze the captured target while Entity consensus finalizes it. Polling
    // a continuously advancing chain here creates a moving target: every slow
    // quorum frame observes a newer empty suffix and the drain never returns.
    await pollCapturedTargets(targets, statuses);
    if (stop?.aborted) return [];
    await processFrame(env);
  }
  return [];
};
