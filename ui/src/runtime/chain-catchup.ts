import type { RuntimeReplica, XLNModule } from '@xln/core/node/api/public/runtime-module';
import { XLNC_MAINNET_CHAIN_ID } from '@xln/core/jurisdiction/adapter/chain-ids';
import { stoppedXlncObserverStatus } from '@xln/core/jurisdiction/adapter/kernel/xlnc-rpc';
import { formatClockFaultSentence } from './clock-fault';
import { nodeMessages } from './desktop';

type CatchupApi = Pick<
  XLNModule,
  'getJWatcherDrainStatus' | 'isJWatcherDrainComplete' | 'observeJWatcherDrainProgress' | 'getJWatcherDrainProgressKey'
>;
type CatchupTarget = Parameters<XLNModule['getJWatcherDrainStatus']>[1];
type DrainStatus = ReturnType<XLNModule['getJWatcherDrainStatus']>;

/** What the wallet screen shows while the j-catchup fence is closed. */
export type ChainSyncView = {
  state: 'syncing' | 'stalled';
  jurisdiction: string;
  through: number;
  target: number;
  /** First positive block checked by this watcher. Zero at startup is not a scan of genesis. */
  startBlock?: number | undefined;
  /** Lowest committed J-root height across local replicas on this Jurisdiction. */
  finalizedRoot?: number | undefined;
} | {
  state: 'history-conflict';
  conflicts: { jurisdiction: string; block: number }[];
} | {
  state: 'starting';
  jurisdiction: string;
} | {
  /** Its node gives no usable answer; `reason` says more when the wallet knows it. */
  state: 'silent';
  jurisdiction: string;
  reason: string | null;
} | {
  /** Its watcher ended for good, before or after the network opened. */
  state: 'halted';
  jurisdiction: string;
  reason?: string;
} | {
  state: 'stopped';
  error: string;
};

/** Catch-up polls only local in-memory state; 100ms keeps unlock snappy without burning CPU. */
export const CHAIN_CATCHUP_POLL_MS = 100;

const STALLED = 'J_WATCHER_DRAIN_STALLED';
const CANCELLED = 'WALLET_LOCKED';

/** The session that started this catch-up no longer owns the wallet (lock, replacement). */
export const isChainCatchupCancelled = (error: unknown): boolean =>
  error instanceof Error && error.message === CANCELLED;

/** Throws WALLET_LOCKED once the session that started this work lost the wallet. */
export const assertSessionOwned = (owns: () => boolean): void => {
  if (!owns()) throw new Error(CANCELLED);
};

let activeCatchup: symbol | null = null;

/** A newer RPC repair supersedes the older wait even within the same wallet. */
export const claimChainCatchupOwnership = (ownsSession: () => boolean): (() => boolean) => {
  if (!ownsSession()) return () => false;
  const claim = Symbol('wallet-chain-catchup');
  activeCatchup = claim;
  return () => activeCatchup === claim && ownsSession();
};

const MAX_NODE_LAG_MINUTES = 10;

/** Its message is written for the person. */
class NodeBehindChainError extends Error {}

/** A node that stopped following its chain still answers, and hides a dispute from a wallet that goes live on it. */
export const assertNodeFollowsChain = (network: string, tipSeconds: number, nowMs = Date.now()): void => {
  const minutes = (nowMs / 1000 - tipSeconds) / 60;
  if (minutes > MAX_NODE_LAG_MINUTES)
    throw new NodeBehindChainError(`The ${network} node is ${Math.ceil(minutes).toLocaleString('en-US')} minutes behind this device's clock. Check the clock.`);
};

const authenticatedThrough = (status: DrainStatus): number =>
  Math.min(
    status.targetBlock,
    status.authenticatedThrough,
    ...status.replicas.map(replica => Math.max(replica.localScannedThrough, replica.authenticatedThrough)),
  );

/** Saved Entity finality does not establish how far this session has verified the chain. */
export const checkingSavedProgress = (through: number, finalizedRoot?: number): boolean =>
  through === 0 && (finalizedRoot ?? 0) > 0;

/**
 * One poll of the shared J-watcher drain criterion; true once every captured
 * target drained. A stall uses the hubs' drain deadline: a hub that stalls
 * fails and its supervisor restarts the catch-up, so the wallet, which has no
 * supervisor, shows the stall and keeps polling with the fence closed. Progress
 * resets the deadline; nothing here ever opens the fence early. The probe
 * throws WALLET_LOCKED, before reading or publishing, once `owns` is false.
 */
export const createChainCatchupProbe = (
  xln: CatchupApi,
  env: RuntimeReplica,
  targets: readonly CatchupTarget[],
  nameOf: (chainId: number) => string,
  publish: (view: ChainSyncView | null) => void,
  owns: () => boolean,
  now: () => number = () => performance.now(),
): (() => boolean) => {
  let progress: ReturnType<CatchupApi['observeJWatcherDrainProgress']> | null = null;
  let shown = '';
  const startBlocks = new Map<number, number>();
  const show = (view: ChainSyncView | null): void => {
    const key = JSON.stringify(view);
    if (key === shown) return;
    shown = key;
    publish(view);
  };
  return () => {
    assertSessionOwned(owns);
    const statuses = targets.map(target => xln.getJWatcherDrainStatus(env, target));
    const lagging = statuses.find(status => !xln.isJWatcherDrainComplete(status));
    if (!lagging) {
      show(null);
      return true;
    }
    const conflicts = new Map<number, number>();
    for (const { adapter } of targets) {
      const block = adapter.getFinalizedHistoryConflictHeight?.();
      if (block != null) conflicts.set(adapter.chainId, block);
    }
    if (conflicts.size > 0) {
      show({
        state: 'history-conflict',
        conflicts: Array.from(conflicts, ([chainId, block]) => ({ jurisdiction: nameOf(chainId), block })),
      });
      return false;
    }
    let stalled = false;
    try {
      progress = xln.observeJWatcherDrainProgress(
        progress,
        statuses.map(xln.getJWatcherDrainProgressKey).join('|'),
        now(),
      );
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith(STALLED)) throw error;
      stalled = true;
    }
    const through = authenticatedThrough(lagging);
    if (through === 0) startBlocks.delete(lagging.chainId);
    else if (!startBlocks.has(lagging.chainId)) startBlocks.set(lagging.chainId, through);
    const replicaRoots = lagging.replicas
      .map(replica => replica.entityFinalizedThrough)
      .filter((height): height is number => Number.isFinite(height) && height >= 0);
    const finalizedRoot = replicaRoots.length > 0 ? Math.min(...replicaRoots) : undefined;
    show({
      state: stalled ? 'stalled' : 'syncing',
      jurisdiction: nameOf(lagging.chainId),
      through,
      target: lagging.targetBlock,
      startBlock: startBlocks.get(lagging.chainId),
      ...(finalizedRoot !== undefined ? { finalizedRoot } : {}),
    });
    return false;
  };
};

/** What keeps the network of this Entity closed; an ordinary sync is no fault. */
export const networkFault = (
  env: RuntimeReplica,
  entityId: string,
  views: readonly ChainSyncView[],
): ChainSyncView | undefined => {
  const owner = Array.from(env.state.eReplicas.values())
    .find(replica => replica.entityId.toLowerCase() === entityId.toLowerCase());
  const network = owner?.state.config.jurisdiction?.name ?? '';
  return views.find(view => {
    if (view.state === 'syncing' || view.state === 'starting') return false;
    if (view.state === 'stopped') return true;
    return view.state === 'history-conflict'
      ? view.conflicts.some(conflict => conflict.jurisdiction === network)
      : view.jurisdiction === network;
  });
};

/** Pending finality or a durable cursor can block completion too, so a stall names no single cause. */
export const chainSyncText = (view: ChainSyncView): string => {
  if (view.state === 'starting') return `${nodeMessages.starting} Payments on ${view.jurisdiction} stay paused until sync completes.`;
  if (view.state === 'stopped') {
    const clockFault = formatClockFaultSentence(view.error);
    if (clockFault) return clockFault;
    if (/^(This wallet |The clock |This browser )/.test(view.error)) return view.error;
    return `Chain sync stopped, so payments on a network that is not open yet stay paused. Reopen the wallet to retry. (${view.error})`;
  }
  if (view.state === 'history-conflict') {
    const positions = view.conflicts.map(({ jurisdiction, block }) =>
      `${jurisdiction} at block ${block.toLocaleString('en-US')}`,
    ).join(', ');
    return `The connected network disagrees with this wallet’s finalized history (${positions}). Payments there are paused. Check the network and RPC in Settings. Your saved wallet data is preserved.`;
  }
  if (view.state === 'silent') {
    const cause = view.reason ?? `The ${view.jurisdiction} node gives no usable answer. If this lasts, choose another RPC in Settings.`;
    return `${cause} This pauses only payments on ${view.jurisdiction}; your last signed balance there is saved on this device. The wallet asks again by itself.`;
  }
  if (view.state === 'halted') {
    if (view.reason) return `${view.reason} Payments on ${view.jurisdiction} stay paused.`;
    return `The wallet stopped following ${view.jurisdiction} after an answer of its node that could not be verified: reload the wallet, and if this repeats, choose another RPC in Settings.`;
  }
  if (checkingSavedProgress(view.through, view.finalizedRoot)) {
    return view.state === 'stalled'
      ? `Chain sync is not progressing. Payments on ${view.jurisdiction} stay paused.`
      : `Payments on ${view.jurisdiction} stay paused until sync completes.`;
  }
  const position = `${view.jurisdiction}: block ${view.through.toLocaleString('en-US')} of ${view.target.toLocaleString('en-US')}`;
  return view.state === 'stalled'
    ? `Chain sync is not progressing. ${position}. Payments there stay paused.`
    : `Syncing ${position}. Payments there open when sync completes.`;
};

/**
 * Opens the j-catchup fence only after `wait` saw the probe report a full
 * drain, for the owning session. The transport starts first, still behind the
 * fence (inbound stays held, readiness stays closed), as hubs and the market
 * maker do: opening wakes the writer, and that wake must never find committed
 * outputs with no transport to send them. `stillClosed` names the networks
 * whose Entities stay behind the fence.
 */
export const openAfterChainCatchup = async (
  xln: Pick<XLNModule, 'setRuntimeDeliveryReady'>,
  env: RuntimeReplica,
  probe: () => boolean,
  owns: () => boolean,
  wait: (probe: () => boolean) => Promise<void>,
  startTransport: () => void | Promise<void>,
  stillClosed: () => ReadonlySet<string> = () => new Set(),
): Promise<void> => {
  await wait(probe);
  assertSessionOwned(owns);
  await startTransport();
  assertSessionOwned(owns);
  xln.setRuntimeDeliveryReady(env, true, stillClosed());
};

export type NetworkOpening = Readonly<{
  /** Asks the node for its final block and returns the drain probe; throws while the node gives no usable answer. */
  capture: (name: string, show: (view: ChainSyncView | null) => void, owns: () => boolean) => Promise<() => boolean>;
  wait: (probe: () => boolean) => Promise<void>;
  startTransport: () => void | Promise<void>;
  /** One view for every network that is not open yet. */
  publish: (views: readonly ChainSyncView[]) => void;
  /** Runs once for each network, right after it opened. */
  opened: (name: string) => Promise<void>;
  /** The pause before a silent network is asked again. */
  pause: () => Promise<void>;
}>;

/**
 * The networks of the own Entities, and those where a company is paid for but not registered yet: its network may hold
 * no Entity of this wallet, and only an open network can finish the registration.
 */
export const networksToOpen = (env: RuntimeReplica): string[] => [...new Set([
  ...Array.from(env.state.eReplicas.values(), owner => owner.state.config.jurisdiction?.name ?? ''),
  ...Array.from(env.infrastructure?.numberedRegistrationIntents?.values() ?? [], record =>
    record.status === 'pending' ? record.request.entities[0]?.config.jurisdiction?.name ?? '' : []).flat(),
])];

/**
 * Every network opens by itself: the first one that caught up opens the fence, and the Entities of
 * the others stay behind it until their own network has caught up too. A silent network is shown
 * and asked again, so a dead node or a halted chain holds back nothing but itself. A failure of
 * the wallet itself ends the catch-up of every network that is not open yet.
 */
export const openEachNetwork = async (
  xln: Pick<XLNModule, 'setRuntimeDeliveryReady' | 'ensurePendingNumberedRegistrationsResumed'>,
  env: RuntimeReplica,
  names: readonly string[],
  owns: () => boolean,
  network: NetworkOpening,
): Promise<void> => {
  const closed = new Set(names);
  const views = new Map<string, ChainSyncView>();
  let ended = false;
  const active = (): boolean => !ended && owns();
  const fixedRpc = (name: string) => env.state.jReplicas.get(name)?.chainId === XLNC_MAINNET_CHAIN_ID;
  const show = (name: string, view: ChainSyncView | null): void => {
    // Both say that the watcher ended for good. The block of a history conflict says more, in whichever order they come.
    const shown = views.get(name)?.state;
    if ((shown === 'halted' || shown === 'history-conflict') && view?.state !== 'history-conflict') return;
    if (view?.state === 'halted' && !view.reason && fixedRpc(name)) {
      view = { ...view, reason: `The wallet stopped following ${name} after an unverifiable reply. Check the connection and reopen the wallet.` };
    }
    if (view) views.set(name, view);
    else views.delete(name);
    network.publish(names.flatMap(other => views.get(other) ?? []));
  };
  const answerOf = async (name: string): Promise<(() => boolean) | null> => {
    for (;;) {
      try {
        return await network.capture(name, view => show(name, view), active);
      } catch (error) {
        assertSessionOwned(active);
        const stopped = stoppedXlncObserverStatus(error);
        if (stopped) {
          show(name, { state: 'halted', jurisdiction: name, reason: nodeMessages[stopped] });
          return null;
        }
        const fixed = fixedRpc(name);
        if (fixed && error instanceof Error && error.name === 'RpcTransportUnavailableError' && error.message === 'XLNC_OBSERVER_NOT_READY') {
          show(name, { state: 'starting', jurisdiction: name });
        } else {
          console.warn(`[chain-catchup] the ${name} node gives no usable answer and is asked again`, error);
          const reason = error instanceof NodeBehindChainError
            ? error.message + (fixed ? '' : ' Or choose another RPC in Settings.')
            : fixed ? `The ${name} node gives no usable answer.` : null;
          show(name, { state: 'silent', jurisdiction: name, reason });
        }
        await network.pause();
        assertSessionOwned(active);
      }
    }
  };
  try {
    await Promise.all(names.map(async name => {
      const probe = await answerOf(name);
      if (!probe) return; // The desktop cannot start this observer. Leave only its network fenced.
      await openAfterChainCatchup(xln, env, probe, active, network.wait, network.startTransport, () => {
        closed.delete(name);
        return new Set(closed);
      });
      // A company that was paid for before the wallet closed: every node goes on with it at its start.
      await xln.ensurePendingNumberedRegistrationsResumed(env, name);
      await network.opened(name);
    }));
  } finally {
    ended = true;
  }
};
