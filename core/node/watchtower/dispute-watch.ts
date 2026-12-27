/**
 * Watchtower dispute-watch sweep.
 *
 * Polls each registered (chain, depository) target for DisputeStarted logs since
 * a persisted cursor, matches the victim (counterentity) against registered
 * devices, and sends a wake notification. Idempotent: wakes are deduped per
 * (collapseKey, tokenHash) so cursor overlap or a crash mid-sweep cannot double
 * wake. This is detection + notify only — it never touches keys, proofs, or the
 * chain beyond read-only getLogs.
 */

import { Depository__factory, EntityRegistry__factory } from '../../../jurisdictions/typechain-types';
import { createXlnJsonRpcProvider } from '../../jurisdiction/adapter';
import { assertWatchtowerRpcUrlAllowed } from './action';
import { buildDisputeWakeNotification, disputeWakeCollapseKey, selectWakeTargets } from './push/dispute-wake';
import { errorMessage } from '../../support/boundary-guards';
import { createStructuredLogger } from '../../support/logger';
import type {
  DisputeWakeEvent,
  DisputeWakeTarget,
  PendingDisputeWake,
  PushSender,
  StoredPushRegistration,
} from './push/types';

const DISPUTE_INTERFACE = Depository__factory.createInterface();
const DISPUTE_STARTED_EVENT = DISPUTE_INTERFACE.getEvent('DisputeStarted');
if (!DISPUTE_STARTED_EVENT) throw new Error('WATCHTOWER_DISPUTE_STARTED_EVENT_MISSING');
const DISPUTE_STARTED_TOPIC = DISPUTE_STARTED_EVENT.topicHash;
const ENTITY_REGISTRY_INTERFACE = EntityRegistry__factory.createInterface();
const BOARD_ACTIVATED_EVENT = ENTITY_REGISTRY_INTERFACE.getEvent('BoardActivated');
if (!BOARD_ACTIVATED_EVENT) throw new Error('WATCHTOWER_BOARD_ACTIVATED_EVENT_MISSING');
const BOARD_ACTIVATED_TOPIC = BOARD_ACTIVATED_EVENT.topicHash;

const DEFAULT_MAX_BLOCK_RANGE = 5_000;
const DEFAULT_MAX_BACKFILL_BLOCKS = 50_000;
const DEFAULT_CONFIRMATIONS = 12;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_LOGS_PER_CHUNK = 10_000;
// About five minutes of 15 s sweeps. A token that keeps failing is dropped
// with an error log instead of being retried forever.
const MAX_WAKE_ATTEMPTS = 20;
const disputeWatchLog = createStructuredLogger('watchtower.dispute_watch');

const uint256ToSafeNumber = (value: unknown, label: string): number => {
  if (typeof value !== 'bigint' || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`WATCHTOWER_DISPUTE_${label}_INVALID`);
  }
  return Number(value);
};

type WatchLog = { topics: readonly string[]; data: string; blockNumber?: number; transactionHash?: string };

type WatchProvider = {
  send: (method: 'eth_chainId', params: []) => Promise<unknown>;
  getBlockNumber: () => Promise<number>;
  getLogs: (filter: {
    address: string;
    topics: string[];
    fromBlock: number;
    toBlock: number;
  }) => Promise<readonly WatchLog[]>;
};

type WatchTarget = {
  chainId: number;
  depositoryAddress: string;
  entityRegistryAddress?: string;
  rpcUrls: string[];
};

export interface DisputeWatchStore {
  listWatchTargets(): Promise<WatchTarget[]>;
  listRegistrationsForTarget(chainId: number, depositoryAddress: string): Promise<StoredPushRegistration[]>;
  getCursor(chainId: number, depositoryAddress: string): Promise<number | null>;
  setCursor(chainId: number, depositoryAddress: string, blockNumber: number): Promise<void>;
  wasRecentlyWoken(key: string): Promise<boolean>;
  markWoken(key: string, at: number): Promise<void>;
  listPendingWakes(chainId: number, depositoryAddress: string): Promise<PendingDisputeWake[]>;
  savePendingWake(wake: PendingDisputeWake): Promise<void>;
  deletePendingWake(wake: PendingDisputeWake): Promise<void>;
}

export type DisputeWatchOptions = {
  allowedRpcUrls?: string[];
  maxBlockRange?: number;
  maxBackfillBlocks?: number;
  backfillOverflowPolicy?: 'fail' | 'advance-to-retained';
  confirmations?: number;
  rpcTimeoutMs?: number;
  maxLogsPerChunk?: number;
  providerFactory?: (rpcUrl: string, chainId: number) => WatchProvider;
  now?: () => number;
};

/** errors counts failed targets; a failed wake is retried, not a target failure. */
export type DisputeWatchResult = {
  targetsScanned: number;
  eventsObserved: number;
  notificationsSent: number;
  notificationsSkipped: number;
  notificationsFailed: number;
  notificationsDropped: number;
  errors: number;
  backfillGapsSkipped?: number;
};

const parseDisputeStarted = (
  log: WatchLog,
  chainId: number,
  depositoryAddress: string,
): DisputeWakeEvent | null => {
  const topic0 = String(log.topics?.[0] || '').toLowerCase();
  if (topic0 !== DISPUTE_STARTED_TOPIC.toLowerCase()) return null;
  try {
    const parsed = DISPUTE_INTERFACE.parseLog({ topics: [...(log.topics || [])], data: String(log.data || '0x') });
    if (!parsed || parsed.name !== 'DisputeStarted') return null;
    return {
      chainId,
      depositoryAddress: depositoryAddress.toLowerCase(),
      sender: String(parsed.args[0]).toLowerCase(),
      counterentity: String(parsed.args[1]).toLowerCase(),
      nonce: uint256ToSafeNumber(parsed.args[2], 'NONCE'),
      blockNumber: Number(log.blockNumber || 0),
      ...(log.transactionHash ? { txHash: String(log.transactionHash) } : {}),
    };
  } catch (error) {
    const location = `${chainId}:${depositoryAddress.toLowerCase()}:${Number(log.blockNumber || 0)}`;
    throw new Error(`WATCHTOWER_DISPUTE_MATCHING_LOG_INVALID:${location}:${errorMessage(error)}`, { cause: error });
  }
};

const parseBoardActivated = (
  log: WatchLog,
  chainId: number,
  depositoryAddress: string,
  entityRegistryAddress: string,
): DisputeWakeEvent | null => {
  const topic0 = String(log.topics?.[0] || '').toLowerCase();
  if (topic0 !== BOARD_ACTIVATED_TOPIC.toLowerCase()) return null;
  try {
    const parsed = ENTITY_REGISTRY_INTERFACE.parseLog({ topics: [...(log.topics || [])], data: String(log.data || '0x') });
    if (!parsed || parsed.name !== 'BoardActivated') return null;
    return {
      kind: 'board_activated',
      chainId,
      depositoryAddress: depositoryAddress.toLowerCase(),
      entityRegistryAddress: entityRegistryAddress.toLowerCase(),
      sender: String(parsed.args[0]).toLowerCase(),
      counterentity: '*',
      nonce: uint256ToSafeNumber(parsed.args[4], 'BOARD_EPOCH'),
      blockNumber: Number(log.blockNumber || 0),
      ...(log.transactionHash ? { txHash: String(log.transactionHash) } : {}),
    };
  } catch (error) {
    const location = `${chainId}:${entityRegistryAddress.toLowerCase()}:${Number(log.blockNumber || 0)}`;
    throw new Error(`WATCHTOWER_BOARD_ACTIVATED_LOG_INVALID:${location}:${errorMessage(error)}`, { cause: error });
  }
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_TIMEOUT:${timeoutMs}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Registrations are unauthenticated, so their RPC URLs are candidates only: a
 * candidate must pass the operator allowlist and prove the target chain id
 * before its logs can move the cursor. A wrong-chain URL from a newer
 * registration used to scan another chain and push the cursor to its head.
 */
const destroyWatchProviderSafely = (
  provider: unknown,
  fields: Record<string, unknown>,
): void => {
  if (typeof (provider as { destroy?: () => unknown } | null)?.destroy !== 'function') return;
  try {
    void Promise.resolve((provider as { destroy: () => unknown }).destroy()).catch((destroyError: unknown) => {
      disputeWatchLog.warn('target.rpc_destroy_failed', { ...fields, error: errorMessage(destroyError) });
    });
  } catch (destroyError: unknown) {
    disputeWatchLog.warn('target.rpc_destroy_failed', { ...fields, error: errorMessage(destroyError) });
  }
};

const connectTargetProvider = async (
  target: WatchTarget,
  options: DisputeWatchOptions | undefined,
  rpcTimeoutMs: number,
): Promise<WatchProvider> => {
  const customProviderFactory = options?.providerFactory;
  const providerFactory = customProviderFactory
    || ((rpcUrl: string, chainId: number) => createXlnJsonRpcProvider(rpcUrl, chainId));
  for (const candidate of target.rpcUrls) {
    try {
      const rpcUrl = customProviderFactory
        ? candidate
        : assertWatchtowerRpcUrlAllowed(candidate, options?.allowedRpcUrls);
      const provider = providerFactory(rpcUrl, target.chainId);
      try {
        const chainId = await withTimeout(provider.send('eth_chainId', []), rpcTimeoutMs, 'WATCHTOWER_DISPUTE_CHAIN_ID');
        if (typeof chainId !== 'string' || !/^0x[0-9a-f]+$/i.test(chainId) || BigInt(chainId) !== BigInt(target.chainId)) {
          throw new Error(`WATCHTOWER_DISPUTE_RPC_CHAIN_ID_MISMATCH:${String(chainId)}`);
        }
        return provider;
      } catch (probeError) {
        if (!customProviderFactory) {
          destroyWatchProviderSafely(provider, { chainId: target.chainId, rpcUrl: candidate });
        }
        throw probeError;
      }
    } catch (error) {
      disputeWatchLog.warn('target.rpc_rejected', {
        chainId: target.chainId,
        depositoryAddress: target.depositoryAddress,
        rpcUrl: candidate,
        error: errorMessage(error),
      });
    }
  }
  throw new Error(`WATCHTOWER_DISPUTE_RPC_UNAVAILABLE:${target.chainId}:${target.depositoryAddress}`);
};

type WakeContext = {
  store: DisputeWatchStore;
  sender: PushSender;
  now: () => number;
  counts: DisputeWatchResult;
};

/**
 * A failed wake becomes a pending item with bounded retries. Holding the
 * cursor instead let one token whose webhook always fails stop every later
 * dispute of the jurisdiction from being scanned.
 */
const sendWake = async (context: WakeContext, target: DisputeWakeTarget, pending: PendingDisputeWake): Promise<void> => {
  const { store, counts } = context;
  const result = await context.sender.send(buildDisputeWakeNotification(target));
  if (result.ok) {
    await store.markWoken(pending.dedupKey, context.now());
    if (pending.attempts > 0) await store.deletePendingWake(pending);
    counts.notificationsSent += 1;
    return;
  }
  counts.notificationsFailed += 1;
  const attempts = pending.attempts + 1;
  const fields = { dedupKey: pending.dedupKey, attempts, error: String(result.error || 'unknown') };
  if (attempts >= MAX_WAKE_ATTEMPTS) {
    await store.deletePendingWake(pending);
    counts.notificationsDropped += 1;
    disputeWatchLog.error('wake.dropped', fields);
    return;
  }
  await store.savePendingWake({ ...pending, attempts });
  disputeWatchLog.warn('wake.failed', fields);
};

const retryPendingWakes = async (
  context: WakeContext,
  pendingWakes: readonly PendingDisputeWake[],
  registrations: readonly StoredPushRegistration[],
): Promise<void> => {
  for (const pending of pendingWakes) {
    if (await context.store.wasRecentlyWoken(pending.dedupKey)) {
      await context.store.deletePendingWake(pending);
      continue;
    }
    const target = selectWakeTargets(pending.event, registrations)
      .find(candidate => candidate.registration.tokenHash === pending.tokenHash);
    if (target) {
      await sendWake(context, target, pending);
      continue;
    }
    await context.store.deletePendingWake(pending);
    context.counts.notificationsDropped += 1;
    disputeWatchLog.warn('wake.unregistered', { dedupKey: pending.dedupKey });
  }
};

const wakeVictims = async (
  context: WakeContext,
  event: DisputeWakeEvent,
  registrations: readonly StoredPushRegistration[],
  pendingKeys: ReadonlySet<string>,
): Promise<void> => {
  for (const target of selectWakeTargets(event, registrations)) {
    const dedupKey = `${disputeWakeCollapseKey(event)}:${target.registration.tokenHash}`;
    // A pending wake is retried by retryPendingWakes, never restarted by a rescan.
    if (pendingKeys.has(dedupKey) || await context.store.wasRecentlyWoken(dedupKey)) {
      context.counts.notificationsSkipped += 1;
      continue;
    }
    const pending = { dedupKey, tokenHash: target.registration.tokenHash, event, attempts: 0, firstFailedAt: context.now() };
    await sendWake(context, target, pending);
  }
};

export const runDisputeWatchSweep = async (
  store: DisputeWatchStore,
  sender: PushSender,
  options?: DisputeWatchOptions,
): Promise<DisputeWatchResult> => {
  const now = options?.now || (() => Date.now());
  const maxBlockRange = Math.max(100, Math.floor(Number(options?.maxBlockRange ?? DEFAULT_MAX_BLOCK_RANGE)));
  const maxBackfill = Math.max(maxBlockRange, Math.floor(Number(options?.maxBackfillBlocks ?? DEFAULT_MAX_BACKFILL_BLOCKS)));
  const confirmations = Math.max(0, Math.floor(Number(options?.confirmations ?? DEFAULT_CONFIRMATIONS)));
  const rpcTimeoutMs = Math.max(1, Math.floor(Number(options?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)));
  const maxLogsPerChunk = Math.max(1, Math.floor(Number(options?.maxLogsPerChunk ?? DEFAULT_MAX_LOGS_PER_CHUNK)));

  const watchTargets = await store.listWatchTargets();
  const counts: DisputeWatchResult = {
    targetsScanned: watchTargets.length,
    eventsObserved: 0,
    notificationsSent: 0,
    notificationsSkipped: 0,
    notificationsFailed: 0,
    notificationsDropped: 0,
    errors: 0,
  };
  const context: WakeContext = { store, sender, now, counts };

  for (const target of watchTargets) {
    try {
      const registrations = await store.listRegistrationsForTarget(target.chainId, target.depositoryAddress);
      const pendingWakes = await store.listPendingWakes(target.chainId, target.depositoryAddress);
      await retryPendingWakes(context, pendingWakes, registrations);
      if (registrations.length === 0) continue;
      const pendingKeys = new Set(pendingWakes.map(pending => pending.dedupKey));
      const provider = await connectTargetProvider(target, options, rpcTimeoutMs);
      try {
        const head = Math.max(0, Math.floor(Number(await withTimeout(
          provider.getBlockNumber(),
          rpcTimeoutMs,
          'WATCHTOWER_DISPUTE_HEAD',
        ))));
        const safeHead = Math.max(0, head - confirmations);
        const storedCursor = await store.getCursor(target.chainId, target.depositoryAddress);
        const requestedFrom = storedCursor !== null ? storedCursor + 1 : safeHead - maxBlockRange;
        const retainedFrom = Math.max(0, safeHead - maxBackfill);
        if (storedCursor !== null && requestedFrom < retainedFrom) {
          if (options?.backfillOverflowPolicy !== 'advance-to-retained') {
            throw new Error(
              `WATCHTOWER_DISPUTE_BACKFILL_LIMIT_EXCEEDED:` +
              `${target.chainId}:${target.depositoryAddress}:${requestedFrom}:${retainedFrom}`,
            );
          }
          counts.backfillGapsSkipped = (counts.backfillGapsSkipped ?? 0) + 1;
          disputeWatchLog.warn('target.backfill_gap_skipped', {
            chainId: target.chainId,
            depositoryAddress: target.depositoryAddress,
            skippedFromBlock: requestedFrom,
            skippedToBlock: retainedFrom - 1,
            safeHead,
          });
        }
        const flooredFrom = Math.max(0, requestedFrom, retainedFrom);
        if (flooredFrom > safeHead) continue;

        for (let start = flooredFrom; start <= safeHead; start += maxBlockRange) {
          const end = Math.min(safeHead, start + maxBlockRange - 1);
          const logs = await withTimeout(provider.getLogs({
              fromBlock: start,
              toBlock: end,
              address: target.depositoryAddress,
              topics: [DISPUTE_STARTED_TOPIC],
            }), rpcTimeoutMs, 'WATCHTOWER_DISPUTE_LOGS');
          if (logs.length > maxLogsPerChunk) {
            throw new Error(`WATCHTOWER_DISPUTE_LOG_LIMIT:${logs.length}:${maxLogsPerChunk}`);
          }
          for (const log of logs) {
            const event = parseDisputeStarted(log, target.chainId, target.depositoryAddress);
            if (!event) continue;
            counts.eventsObserved += 1;
            await wakeVictims(context, event, registrations, pendingKeys);
          }
          if (target.entityRegistryAddress) {
            const boardLogs = await withTimeout(provider.getLogs({
              fromBlock: start,
              toBlock: end,
              address: target.entityRegistryAddress,
              topics: [BOARD_ACTIVATED_TOPIC],
            }), rpcTimeoutMs, 'WATCHTOWER_BOARD_LOGS');
            if (boardLogs.length > maxLogsPerChunk) {
              throw new Error(`WATCHTOWER_DISPUTE_LOG_LIMIT:${boardLogs.length}:${maxLogsPerChunk}`);
            }
            for (const log of boardLogs) {
              const event = parseBoardActivated(log, target.chainId, target.depositoryAddress, target.entityRegistryAddress);
              if (!event) continue;
              counts.eventsObserved += 1;
              await wakeVictims(context, event, registrations, pendingKeys);
            }
          }
          // Every wake of this chunk is delivered or durably pending.
          await store.setCursor(target.chainId, target.depositoryAddress, end);
        }
      } finally {
        if (!options?.providerFactory) {
          destroyWatchProviderSafely(provider, {
            chainId: target.chainId,
            depositoryAddress: target.depositoryAddress,
          });
        }
      }
    } catch (error) {
      counts.errors += 1;
      disputeWatchLog.error('target.failed', {
        chainId: target.chainId,
        depositoryAddress: target.depositoryAddress,
        error: errorMessage(error),
      });
    }
  }

  return counts;
};
