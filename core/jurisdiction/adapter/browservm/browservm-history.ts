import { resolveDisputeLogReferences, disputeReferenceFilter } from '../events/dispute/log-reference';
import type { Depository, EntityRegistry } from '../../../../jurisdictions/typechain-types/index';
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

/** Scan on events, imports and restarts. Scenarios use events and explicit polls without timers. */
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
    const subscription = watcherUnsubscribe;
    if (!env || !subscription) return;
    const stopped = () =>
      watcherUnsubscribe !== subscription || (env.infrastructure?.persistenceQuiescing && !env.scenarioMode);
    if (stopped()) return;
    const { watcherReplica, targetBlock, committedCursor, minimumLocalScan, firstUnreadBlock } =
      readScanWindow(options, env);
    const fromBlock = firstUnreadBlock(minimumLocalScan);
    if (fromBlock > targetBlock) {
      // No outstanding range. Only report a tip already covered by this exact stack and every local seat.
      if (targetBlock > 0 && committedCursor === targetBlock && minimumLocalScan === targetBlock) {
        assertRestoredTip(options, env, watcherReplica, targetBlock);
        progress = { scannedThroughHeight: targetBlock };
      }
      return;
    }
    const tipBlockHash = options.browserVM.getBlockHashAt(targetBlock);
    const logs = await options.browserVM.getAuthenticatedLogsForRange(fromBlock, targetBlock, [
      options.depositoryAddress,
      options.entityRegistryAddress,
    ]);
    if (stopped()) return;
    const { byBlock, authorityTxsByBlock } = await collectHistoricalEvents(
      options,
      env,
      logs,
      fromBlock,
      targetBlock,
      tipBlockHash,
    );
    if (stopped()) return;
    // An Entity imported during the read may need an earlier block. Restart before staging any logs.
    if (firstUnreadBlock(getMinimumScannedSignerJHeight(env, watcherReplica)) < fromBlock) {
      wakePending = true;
      return;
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
      // This transaction already mined. Retry from the same cursor after giving the Runtime time to drain.
      wakePending = false;
      retry = setTimeout(wake, RETRY_WHEN_FULL_MS);
      return;
    } finally {
      settleSeenLogs(txCounter, enqueued);
    }
    progress = { scannedThroughHeight: Math.max(progress.scannedThroughHeight, targetBlock) };
  };

  const drainPolls = async (): Promise<void> => {
    try {
      do {
        if (retry) clearTimeout(retry);
        retry = null;
        wakePending = false;
        await poll();
      } while (wakePending);
    } finally {
      pollInFlight = null;
    }
  };

  // Share the startup poll with immediate callers before even a synchronous restored-tip check runs.
  const pollSerialized = (): Promise<void> => pollInFlight ??= Promise.resolve().then(drainPolls);

  // An event and an import can both arrive after the active scan chose its last block.
  const requestScan = (): Promise<void> => {
    wakePending = true;
    return pollSerialized();
  };

  const wake = (): void => {
    if (!watcherEnv || watcherEnv.scenarioMode) return;
    void requestScan();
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
      watcherUnsubscribe = options.browserVM.onAny(requestScan);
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
