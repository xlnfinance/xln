import { resolveDisputeLogReferences, disputeReferenceFilter } from '../events/dispute/log-reference';
import type { Depository, EntityRegistry } from '../../../../jurisdictions/typechain-types/index';
import { isRuntimeMempoolCapacityError } from '../../../runtime/mempool/input-queue';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import {
  buildRegisteredTokenCursorTx,
  enqueueJHistoryRange,
  findWatcherJurisdictionReplica,
  getMinimumScannedSignerJHeight,
  processEventBatch,
  settleSeenLogs,
  stageSeenLogs,
  updateWatcherJurisdictionCursor,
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

const RETRY_WHEN_FULL_MS = 100;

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
    const event = await resolveDisputeLogReferences(decoded, async item =>
      options.browserVM.getLogs(disputeReferenceFilter(item, options.depositoryAddress)));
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

/**
 * Reads the in-process chain into its Runtime. What holds:
 * - every mined block is read, also one mined while a scan runs;
 * - a full Runtime delays a scan and never fails the transaction whose event asked for it;
 * - a start reads what a stop left unread, and nothing enters a Runtime after its stop;
 * - an Entity imported during a scan is read from its own first block, and one whose import commits after a scan
 *   gets the events of that scan again;
 * - a scenario drives its scans by hand: there no timer and no wake starts one, and a full Runtime is an error.
 */
export const createBrowserVmHistoryWatcher = (options: BrowserVmHistoryOptions) => {
  let watcherUnsubscribe: (() => void) | null = null;
  let watcherEnv: RuntimeReplica | null = null;
  let pollInFlight: Promise<void> | null = null;
  let wakePending = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let progress: BrowserVmWatcherProgress = {
    scannedThroughHeight: 0,
  };
  const txCounter: EventBatchCounter = { value: 0 };

  const poll = async (): Promise<void> => {
    const env = watcherEnv;
    if (!env) return;
    const watcherReplica = findWatcherJurisdictionReplica(env, options.depositoryAddress, options.chainId);
    if (!watcherReplica) {
      throw new Error(`BROWSERVM_WATCHER_JURISDICTION_MISSING:${options.chainId}:${options.depositoryAddress}`);
    }
    const targetBlock = Number(options.browserVM.getBlockNumber());
    const committedCursor = Number(watcherReplica.blockNumber ?? 0n);
    const nextFromBlock = (): number => {
      const minimumLocalScan = getMinimumScannedSignerJHeight(env, watcherReplica);
      return Math.max(
        options.browserVM.getEntityRegistryDeploymentBlock(),
        Math.min(committedCursor + 1, minimumLocalScan === null ? committedCursor + 1 : minimumLocalScan + 1),
      );
    };
    if (!Number.isSafeInteger(targetBlock) || targetBlock < 0) {
      throw new Error(`BROWSERVM_WATCHER_TARGET_INVALID:${String(targetBlock)}`);
    }
    if (!Number.isSafeInteger(committedCursor) || committedCursor < 0) {
      throw new Error(`BROWSERVM_WATCHER_CURSOR_INVALID:${String(committedCursor)}`);
    }
    const fromBlock = nextFromBlock();
    if (fromBlock > targetBlock) return;
    const tipBlockHash = options.browserVM.getBlockHashAt(targetBlock);
    const logs = await options.browserVM.getAuthenticatedLogsForRange(fromBlock, targetBlock, [
      options.depositoryAddress,
      options.entityRegistryAddress,
    ]);
    const { byBlock, authorityTxsByBlock } = await collectHistoricalEvents(
      options,
      env,
      logs,
      fromBlock,
      targetBlock,
      tipBlockHash,
    );
    // Stopped while it read: nothing may enter a Runtime that drains.
    if (watcherEnv !== env || (env.infrastructure?.persistenceQuiescing && !env.scenarioMode)) return;
    // An Entity imported while it read is behind this range: its history starts with its own first block.
    if (nextFromBlock() < fromBlock) {
      wakePending = true;
      return;
    }
    // A poll that throws before its enqueue is re-read from the same block;
    // its dedup keys must not outlive it or those J events are dropped.
    stageSeenLogs(txCounter);
    let enqueued = false;
    let observedInputs: ReturnType<typeof buildObservedInputs>;
    let range: ReturnType<typeof enqueueJHistoryRange>;
    try {
      observedInputs = buildObservedInputs(
        options,
        env,
        byBlock,
        authorityTxsByBlock,
        txCounter,
        fromBlock <= committedCursor,
      );
      range = enqueueJHistoryRange(
        env,
        observedInputs,
        targetBlock,
        tipBlockHash,
        options.depositoryAddress,
        buildHistoryHeaders(options.browserVM, fromBlock, targetBlock),
        options.chainId,
      );
      enqueued = true;
    } finally {
      settleSeenLogs(txCounter, enqueued);
    }
    if (observedInputs.length > 0 || range.scannedReplicaKeys.length > 0) {
      updateWatcherJurisdictionCursor(env, targetBlock, options.depositoryAddress, options.chainId);
    }
    progress = { scannedThroughHeight: Math.max(progress.scannedThroughHeight, targetBlock) };
  };

  const pollSerialized = async (): Promise<void> => {
    if (pollInFlight) return await pollInFlight;
    const currentPoll = (async () => {
      try {
        do {
          wakePending = false;
          await poll();
        } while (wakePending);
      } catch (error) {
        // Any other fault reaches the caller; from a wake it surfaces as an unhandled rejection.
        const queue = watcherEnv?.runtimeMempool;
        // A range that an empty queue refuses would be refused forever.
        const mayFitLater = queue && queue.runtimeTxs.length + queue.entityInputs.length > 0;
        if (!mayFitLater || watcherEnv?.scenarioMode || !isRuntimeMempoolCapacityError(error)) throw error;
        // Full for now. The blocks stay on the chain, and the range is read again.
        if (retry) clearTimeout(retry);
        retry = setTimeout(wake, RETRY_WHEN_FULL_MS);
      } finally {
        // At once after the last look at the flag: a wake a moment later must start a scan of its own.
        pollInFlight = null;
      }
    })();
    pollInFlight = currentPoll;
    await currentPoll;
  };

  const wake = (): void => {
    if (!watcherEnv || watcherEnv.scenarioMode) return;
    // Somebody new may need events that were read before it came.
    delete txCounter._seenLogs;
    wakePending = true;
    void pollSerialized();
  };

  const stopWatching = (): void => {
    watcherUnsubscribe?.();
    watcherUnsubscribe = null;
    watcherEnv = null;
    wakePending = false;
    if (retry) clearTimeout(retry);
    retry = null;
  };

  return {
    startWatching(env: RuntimeReplica): void {
      if (watcherUnsubscribe) return;
      watcherEnv = env;
      delete txCounter._seenLogs;
      watcherUnsubscribe = options.browserVM.onAny(async () => {
        if (!watcherEnv) return;
        // A scan under way may end before this block.
        wakePending = true;
        await pollSerialized();
      });
      wake();
    },
    wakeWatcher: wake,
    isWatching: (): boolean => watcherUnsubscribe !== null,
    stopWatching,
    async stopWatchingAndWait(): Promise<void> {
      stopWatching();
      if (pollInFlight) await pollInFlight;
    },
    pollNow: pollSerialized,
    getProgress: (): BrowserVmWatcherProgress => progress,
  };
};
