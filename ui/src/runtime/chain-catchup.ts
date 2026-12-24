import type { RuntimeReplica, XLNModule } from '@xln/core/node/api/public/runtime-module';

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
} | {
  state: 'history-conflict';
  conflicts: { jurisdiction: string; block: number }[];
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

/** A node that stopped following its chain still answers, and hides a dispute from a wallet that goes live on it. */
export const assertNodeFollowsChain = (network: string, tipSeconds: number, nowMs = Date.now()): void => {
  const minutes = (nowMs / 1000 - tipSeconds) / 60;
  if (minutes > MAX_NODE_LAG_MINUTES)
    throw new Error(`The ${network} node is ${Math.ceil(minutes).toLocaleString('en-US')} minutes behind this device's clock. Check the clock, or choose another RPC in Settings.`);
};

const authenticatedThrough = (status: DrainStatus): number =>
  Math.min(
    status.targetBlock,
    status.authenticatedThrough,
    ...status.replicas.map(replica => Math.max(replica.localScannedThrough, replica.authenticatedThrough)),
  );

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
    show({
      state: stalled ? 'stalled' : 'syncing',
      jurisdiction: nameOf(lagging.chainId),
      through: authenticatedThrough(lagging),
      target: lagging.targetBlock,
    });
    return false;
  };
};

/** Pending finality or a durable cursor can block completion too, so a stall names no single cause. */
export const chainSyncText = (view: ChainSyncView): string => {
  if (view.state === 'stopped') {
    return `Chain sync stopped, so new payments stay paused. Reopen the wallet to retry. (${view.error})`;
  }
  if (view.state === 'history-conflict') {
    const positions = view.conflicts.map(({ jurisdiction, block }) =>
      `${jurisdiction} at block ${block.toLocaleString('en-US')}`,
    ).join(', ');
    return `The connected network disagrees with this wallet’s finalized history (${positions}). Payments are paused. Check the network and RPC in Settings. Your saved wallet data is preserved.`;
  }
  const position = `${view.jurisdiction}: block ${view.through.toLocaleString('en-US')} of ${view.target.toLocaleString('en-US')}`;
  return view.state === 'stalled'
    ? `Chain sync is not progressing. ${position}. Payments stay paused.`
    : `Syncing ${position}. Payments open when sync completes.`;
};

/**
 * Opens the j-catchup fence only after `wait` saw the probe report a full
 * drain, for the owning session. The transport starts first, still behind the
 * fence (inbound stays held, readiness stays closed), as hubs and the market
 * maker do: opening wakes the writer, and that wake must never find committed
 * outputs with no transport to send them.
 */
export const openAfterChainCatchup = async (
  xln: Pick<XLNModule, 'setRuntimeDeliveryReady'>,
  env: RuntimeReplica,
  probe: () => boolean,
  owns: () => boolean,
  wait: (probe: () => boolean) => Promise<void>,
  startTransport: () => void | Promise<void>,
): Promise<void> => {
  await wait(probe);
  assertSessionOwned(owns);
  await startTransport();
  assertSessionOwned(owns);
  xln.setRuntimeDeliveryReady(env, true);
};
