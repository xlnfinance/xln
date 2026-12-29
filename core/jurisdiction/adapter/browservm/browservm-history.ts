import { resolveDisputeLogReferences, disputeReferenceFilter } from '../events/dispute/log-reference';
import { attachRevealedSecrets } from '../events/dispute/revealed-secrets';
import type { Depository, EntityRegistry } from '../../../../jurisdictions/typechain-types/index';
import { createStructuredLogger } from '../../../support/logger';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import { isRuntimeMempoolCapacityError } from '../../../runtime/mempool/input-queue';
import { getJScanHistory } from '../../../runtime/mempool/j-scan-carry';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import {
  buildRegisteredTokenCursorTx,
  enqueueJHistoryRange,
  findWatcherJurisdictionReplica,
  getMinimumScannedSignerJHeight,
  isEntityReplicaRelevantToWatcher,
  processEventBatch,
  settleSeenLogs,
  stageSeenLogs,
  type EventBatchCounter,
} from '../watcher';
import type { JEvent, JEventIngress } from '../types';
import type { BrowserVMProvider } from './browservm-provider';
import type { AuthenticatedRpcLog } from '../../machine/receipt-codec';
import {
  buildCertifiedRegistrationEvidence,
  markLocalJAuthorityRuntimeTx,
} from '../../machine/registration-evidence';
import { CANONICAL_J_EVENTS } from '../../machine/event-catalog';
import { decodeJEventLog } from '../../machine/events/log-decoder';
import { getJEventJurisdictionRef } from '../../machine/event-observation';
import { getEntityCertifiedJAnchor, getValidatorJExpectedBlockHash } from '../../machine/local-history';

const historyLog = createStructuredLogger('jadapter.browservm.history');
const RETRY_WHEN_FULL_MS = 100;
const MAX_READ_RETRY_MS = 5_000;

type BrowserVmHistoryOptions = {
  chainId: number;
  depositoryAddress: string;
  entityRegistryAddress: string;
  depository: Depository;
  entityRegistry: EntityRegistry;
  browserVM: BrowserVMProvider;
};

type BrowserVmWatcherProgress = {
  scannedThroughHeight: number;
};

const decodeHistoricalLog = (options: BrowserVmHistoryOptions, log: AuthenticatedRpcLog): JEvent => {
  const address = log.address.toLowerCase();
  const carrier =
    address === options.depositoryAddress.toLowerCase()
      ? options.depository
      : address === options.entityRegistryAddress.toLowerCase()
        ? options.entityRegistry
        : null;
  if (!carrier) throw new Error(`BROWSERVM_HISTORICAL_LOG_ADDRESS_UNEXPECTED:${address}`);
  return decodeJEventLog(
    log,
    carrier.interface,
    {
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    },
    `BROWSERVM_HISTORICAL_LOG_DECODE_FAILED:block=${log.blockNumber}` +
      `:tx=${log.transactionHash}:index=${log.logIndex}`,
  );
};

const buildHistoryHeaders = (
  browserVM: BrowserVMProvider,
  fromBlock: number,
  targetBlock: number,
): Array<{ jHeight: number; jBlockHash: string }> =>
  Array.from({ length: targetBlock - fromBlock + 1 }, (_, index) => {
    const jHeight = fromBlock + index;
    return { jHeight, jBlockHash: browserVM.getBlockHashAt(jHeight) };
  });

const collectHistoricalEvents = async (
  options: BrowserVmHistoryOptions,
  env: RuntimeReplica,
  logs: AuthenticatedRpcLog[],
  fromBlock: number,
  targetBlock: number,
  tipBlockHash: string,
): Promise<{
  byBlock: Map<number, JEventIngress[]>;
  authorityTxsByBlock: Map<number, RuntimeTx[]>;
}> => {
  const byBlock = new Map<number, JEventIngress[]>();
  const authorityTxsByBlock = new Map<number, RuntimeTx[]>();
  const watcherReplica = findWatcherJurisdictionReplica(env, options.depositoryAddress, options.chainId);
  if (!watcherReplica) {
    throw new Error(`BROWSERVM_WATCHER_JURISDICTION_MISSING:${options.chainId}:${options.depositoryAddress}`);
  }
  for (const log of logs) {
    const decoded = decodeHistoricalLog(options, log);
    const block = Number(decoded.blockNumber);
    if (!Number.isSafeInteger(block) || block < fromBlock || block > targetBlock) {
      throw new Error(`BROWSERVM_HISTORICAL_LOG_HEIGHT_INVALID:${String(decoded.blockNumber)}`);
    }
    if (
      log.address.toLowerCase() === options.depositoryAddress.toLowerCase() &&
      decoded.name === 'TokenRegistered'
    ) {
      const registry = await options.browserVM.getTokenRegistry();
      authorityTxsByBlock.set(block, [
        ...(authorityTxsByBlock.get(block) ?? []),
        buildRegisteredTokenCursorTx(decoded.args, options.depositoryAddress, options.chainId, registry),
      ]);
      continue;
    }
    if (!CANONICAL_J_EVENTS.some(name => name === decoded.name)) continue;
    const event = await attachRevealedSecrets(await resolveDisputeLogReferences(decoded, async item =>
      options.browserVM.getLogs(disputeReferenceFilter(item, options.depositoryAddress))),
    options.browserVM.getClauseEvaluatorAddress(), options.browserVM);
    const events = byBlock.get(block) ?? [];
    events.push(event);
    byBlock.set(block, events);
    if (
      log.address.toLowerCase() === options.entityRegistryAddress.toLowerCase() &&
      (event.name === 'EntityRegistered' || event.name === 'FoundationBootstrapped')
    ) {
      const evidence = buildCertifiedRegistrationEvidence(env, watcherReplica, event.name, log, {
        observedThroughHeight: targetBlock,
        observedTipBlockHash: tipBlockHash,
        observedHeadHeight: targetBlock,
        confirmationDepth: 0,
      });
      authorityTxsByBlock.set(block, [
        ...(authorityTxsByBlock.get(block) ?? []),
        markLocalJAuthorityRuntimeTx({
          type: 'recordAuthenticatedJAuthority',
          data: evidence,
        }),
      ]);
    }
  }
  return { byBlock, authorityTxsByBlock };
};

const buildObservedInputs = (
  options: BrowserVmHistoryOptions,
  env: RuntimeReplica,
  byBlock: Map<number, JEventIngress[]>,
  authorityTxsByBlock: Map<number, RuntimeTx[]>,
  txCounter: EventBatchCounter,
  historicalReplicaCatchUp: boolean,
) => {
  const inputs = [];
  for (const [blockNumber, events] of [...byBlock.entries()].sort(([left], [right]) => left - right)) {
    events.sort((left, right) => Number(left.logIndex) - Number(right.logIndex));
    const blockHash = events[0]?.blockHash;
    if (!blockHash) throw new Error(`BROWSERVM_HISTORICAL_BLOCK_HASH_MISSING:${blockNumber}`);
    const input = processEventBatch(
      events,
      env,
      blockNumber,
      blockHash,
      txCounter,
      'browservm',
      options.depositoryAddress,
      true,
      'chain',
      options.chainId,
      historicalReplicaCatchUp,
      authorityTxsByBlock.get(blockNumber) ?? [],
    );
    if (input) inputs.push(input);
  }
  for (const [blockNumber, authorityTxs] of [...authorityTxsByBlock.entries()].sort(([left], [right]) => left - right)) {
    if (byBlock.has(blockNumber) || authorityTxs.length === 0) continue;
    inputs.push({ timestamp: blockNumber, runtimeTxs: [...authorityTxs], entityInputs: [] });
  }
  return inputs;
};

/** The VM may be idle after restore. A saved height alone cannot identify the block at that height. */
const assertRestoredTip = (options: BrowserVmHistoryOptions, env: RuntimeReplica, watcher: JReplica, height: number): void => {
  const { browserVM, depositoryAddress, entityRegistryAddress, chainId } = options;
  if (browserVM.getChainId() !== BigInt(chainId)
    || browserVM.getDepositoryAddress().toLowerCase() !== depositoryAddress.toLowerCase()
    || browserVM.getEntityRegistryAddress().toLowerCase() !== entityRegistryAddress.toLowerCase()
    || watcher.contracts?.entityRegistry?.toLowerCase() !== entityRegistryAddress.toLowerCase()) {
    throw new Error(`BROWSERVM_WATCHER_STACK_CONFLICT:${chainId}:${depositoryAddress}`);
  }
  const hash = browserVM.getBlockHashAt(height).toLowerCase();
  const jurisdiction = getJEventJurisdictionRef(watcher).toLowerCase();
  for (const [key, replica] of env.state.eReplicas) {
    if (!isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const history = getJScanHistory(env, key, replica);
    const source = history?.jurisdictionRef ?? getEntityCertifiedJAnchor(replica.state)?.jurisdictionRef;
    if (source?.toLowerCase() !== jurisdiction || getValidatorJExpectedBlockHash(replica.state, history, height) !== hash) {
      throw new Error(`BROWSERVM_WATCHER_TIP_CONFLICT:${height}:${key}`);
    }
  }
};

/** Hold the committed head fixed while a page is being read. A newly imported seat can move its start back. */
const readScanWindow = (options: BrowserVmHistoryOptions, env: RuntimeReplica) => {
  const watcherReplica = findWatcherJurisdictionReplica(env, options.depositoryAddress, options.chainId);
  if (!watcherReplica) {
    throw new Error(`BROWSERVM_WATCHER_JURISDICTION_MISSING:${options.chainId}:${options.depositoryAddress}`);
  }
  const targetBlock = Number(options.browserVM.getBlockNumber());
  const committedCursor = Number(watcherReplica.blockNumber ?? 0n);
  const minimumLocalScan = getMinimumScannedSignerJHeight(env, watcherReplica);
  if (!Number.isSafeInteger(targetBlock) || targetBlock < 0) {
    throw new Error(`BROWSERVM_WATCHER_TARGET_INVALID:${String(targetBlock)}`);
  }
  if (!Number.isSafeInteger(committedCursor) || committedCursor < 0) {
    throw new Error(`BROWSERVM_WATCHER_CURSOR_INVALID:${String(committedCursor)}`);
  }
  const firstUnreadBlock = (localHeight: number | null): number => Math.max(
    options.browserVM.getEntityRegistryDeploymentBlock(),
    Math.min(committedCursor + 1, localHeight === null ? committedCursor + 1 : localHeight + 1),
  );
  return { watcherReplica, targetBlock, committedCursor, minimumLocalScan, firstUnreadBlock };
};

/** Each start owns its Runtime, scan, progress and deduplication cache. */
type Session = {
  env: RuntimeReplica;
  txCounter: EventBatchCounter;
  progress: BrowserVmWatcherProgress;
  /** Something may have changed since the scan under way looked, or no scan has looked yet. */
  wakePending: boolean;
  /** A background scan is due until a read completes, even if a manual poll takes over its timer. */
  backgroundDue: boolean;
  reading: Promise<void> | null;
  retry: ReturnType<typeof setTimeout> | null;
  readRetryMs: number;
  /** Retain an unclaimed background failure until the next read or an orderly stop. */
  background?: Promise<void>;
};

/** Restart immediately if a new seat needs earlier blocks. A full queue needs time to drain. */
const readChain = async (
  options: BrowserVmHistoryOptions,
  current: Session,
  isCurrent: () => boolean,
): Promise<'done' | 'restart' | 'retry'> => {
  const { env, txCounter } = current;
  // Check again after each asynchronous read because the Runtime can stop or start saving.
  const stopped = (): boolean => !isCurrent() || (!env.scenarioMode && env.infrastructure?.persistenceQuiescing === true);
  if (stopped()) return isCurrent() ? 'retry' : 'done';
  const { watcherReplica, targetBlock, committedCursor, minimumLocalScan, firstUnreadBlock } =
    readScanWindow(options, env);
  const fromBlock = firstUnreadBlock(minimumLocalScan);
  if (fromBlock > targetBlock) {
    // No outstanding range. Only report a tip already covered by this exact stack and every local seat.
    if (targetBlock > 0 && committedCursor === targetBlock && minimumLocalScan === targetBlock) {
      assertRestoredTip(options, env, watcherReplica, targetBlock);
      current.progress = { scannedThroughHeight: targetBlock };
    }
    return 'done';
  }
  const tipBlockHash = options.browserVM.getBlockHashAt(targetBlock);
  const logs = await options.browserVM.getAuthenticatedLogsForRange(fromBlock, targetBlock, [
    options.depositoryAddress,
    options.entityRegistryAddress,
  ]);
  if (stopped()) return isCurrent() ? 'retry' : 'done';
  const { byBlock, authorityTxsByBlock } = await collectHistoricalEvents(
    options,
    env,
    logs,
    fromBlock,
    targetBlock,
    tipBlockHash,
  );
  if (stopped()) return isCurrent() ? 'retry' : 'done';
  // An Entity imported during the read may need an earlier block. Restart before staging any logs.
  if (firstUnreadBlock(getMinimumScannedSignerJHeight(env, watcherReplica)) < fromBlock) {
    return 'restart';
  }
  // A poll that throws before its enqueue is re-read from the same block;
  // its dedup keys must not outlive it or those J events are dropped.
  stageSeenLogs(txCounter);
  let enqueued = false;
  try {
    const observedInputs = buildObservedInputs(
      options,
      env,
      byBlock,
      authorityTxsByBlock,
      txCounter,
      fromBlock <= committedCursor,
    );
    enqueueJHistoryRange(
      env,
      observedInputs,
      targetBlock,
      tipBlockHash,
      options.depositoryAddress,
      buildHistoryHeaders(options.browserVM, fromBlock, targetBlock),
      options.chainId,
      undefined,
      'withRange',
    );
    enqueued = true;
  } catch (error) {
    if (env.scenarioMode || !isRuntimeMempoolCapacityError(error)) throw error;
    // Check before yielding. A frame can drain the queue before the caller sees the rejection.
    const queue = env.runtimeMempool;
    if (!queue?.runtimeTxs.length && !queue?.entityInputs.length && !queue?.jInputs?.length) throw error;
    return 'retry';
  } finally {
    settleSeenLogs(txCounter, enqueued);
  }
  current.progress = { scannedThroughHeight: Math.max(current.progress.scannedThroughHeight, targetBlock) };
  return 'done';
};

/**
 * Scan on events, imports and restarts. A wake during a scan requests another pass.
 * A full queue delays delivery of an already mined block. Scenarios use only events
 * and explicit polls, so they receive the error directly.
 */
export const createBrowserVmHistoryWatcher = (options: BrowserVmHistoryOptions) => {
  let watcherUnsubscribe: (() => void) | null = null;
  let session: Session | null = null;
  let lastProgress: BrowserVmWatcherProgress = { scannedThroughHeight: 0 };
  // Closing the chain waits for reads from stopped sessions too.
  const underWay = new Set<Promise<void>>();

  const wakeSoon = (current: Session, delayMs = RETRY_WHEN_FULL_MS): void => {
    current.backgroundDue = true;
    if (current.retry) clearTimeout(current.retry);
    current.retry = setTimeout(() => scan(current), delayMs);
  };

  const readAll = async (current: Session): Promise<void> => {
    const isCurrent = (): boolean => session === current;
    try {
      do {
        current.wakePending = false;
        if (current.retry) clearTimeout(current.retry);
        current.retry = null;
        const result = await readChain(options, current, isCurrent);
        current.readRetryMs = RETRY_WHEN_FULL_MS;
        if (result === 'retry') {
          if (isCurrent()) wakeSoon(current);
          return;
        }
        if (result === 'restart') current.wakePending = true;
      } while (current.wakePending && isCurrent());
      current.backgroundDue = false;
    } catch (error) {
      if (isCurrent() && !current.env.scenarioMode && current.backgroundDue) {
        wakeSoon(current, current.readRetryMs);
        current.readRetryMs = Math.min(MAX_READ_RETRY_MS, current.readRetryMs * 2);
      }
      throw error;
    } finally {
      // Clear the slot in the same turn as the last check so the next wake starts a new scan.
      current.reading = null;
    }
  };

  const poll = (current: Session, startup = false): Promise<void> => {
    if (current.reading) return current.reading;
    // Share startup with immediate callers before even a synchronous restored-tip check can publish progress.
    const pending = startup ? Promise.resolve().then(() => readAll(current)) : readAll(current);
    const reading = pending.finally(() => { underWay.delete(reading); });
    underWay.add(reading);
    current.reading = reading;
    return reading;
  };

  // Startup and idle wakes have no caller to observe a rejection. Keep the
  // original promise for pollNow and stopWatchingAndWait, including its error.
  const readInBackground = (current: Session, startup = false): void => {
    const reading = poll(current, startup);
    current.background = reading;
    void reading.catch((error: unknown) => {
      if (session !== current) return;
      historyLog.error('scan.failed', { chainId: options.chainId, error });
    });
  };

  const scan = (current: Session): void => {
    if (session !== current || current.env.scenarioMode) return;
    current.wakePending = true;
    current.backgroundDue = true;
    if (!current.reading) readInBackground(current);
  };

  const wake = (): void => {
    if (!session) return;
    // A late import can need events already read for other seats, including in a scenario.
    delete session.txCounter._seenLogs;
    scan(session);
  };

  /** Reads to the head as it is now: a scan under way may have looked before the caller's last change. */
  const pollNow = async (): Promise<void> => {
    if (!session) return;
    session.wakePending = true;
    delete session.background;
    await poll(session);
  };

  const stopWatching = (): void => {
    watcherUnsubscribe?.();
    watcherUnsubscribe = null;
    if (!session) return;
    lastProgress = session.progress;
    if (session.retry) clearTimeout(session.retry);
    session = null;
  };

  return {
    startWatching(env: RuntimeReplica): void {
      if (watcherUnsubscribe) return;
      session = {
        env, txCounter: { value: 0 }, progress: { scannedThroughHeight: 0 },
        wakePending: false, backgroundDue: !env.scenarioMode, reading: null, retry: null, readRetryMs: RETRY_WHEN_FULL_MS,
      };
      const current = session;
      watcherUnsubscribe = options.browserVM.onAny(() => {
        if (session !== current) return;
        // The emitter awaits the read. An idle VM may never send another event.
        if (!current.env.scenarioMode) current.backgroundDue = true;
        return pollNow();
      });
      if (!env.scenarioMode) readInBackground(session, true);
    },
    wakeWatcher: wake,
    isWatching: (): boolean => watcherUnsubscribe !== null,
    stopWatching,
    async stopWatchingAndWait(): Promise<void> {
      const own = session?.reading ?? session?.background;
      stopWatching();
      await Promise.allSettled(underWay);
      // The fault of an earlier session went to whoever asked for its scan.
      await own;
    },
    pollNow,
    getProgress: (): BrowserVmWatcherProgress => session?.progress ?? lastProgress,
  };
};
