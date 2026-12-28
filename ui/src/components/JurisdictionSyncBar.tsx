import '../styles/sync-bar.css';
import { checkingSavedProgress, type ChainSyncView } from '../runtime/chain-catchup';
import { nodeMessages } from '../runtime/desktop';

export type SyncBarState = 'synced' | 'starting' | 'syncing' | 'stalled' | 'silent' | 'halted' | 'history-conflict';

export type ResolvedSyncBar = Readonly<{
  through: number;
  target: number;
  startBlock: number;
  finalizedRoot: number | undefined;
  state: SyncBarState;
  detail: string | undefined;
}>;

/** Single projection shared by NetworkMenu and Settings/Networks so status never lies on conflict or stop. */
export function resolveJurisdictionSync(
  name: string,
  head: number,
  finalizedRoot: number | undefined,
  syncViews: readonly ChainSyncView[],
): ResolvedSyncBar {
  const stoppedView = syncViews.find(view => view.state === 'stopped');
  const conflictView = syncViews.find(view => view.state === 'history-conflict' && view.conflicts.some(c => c.jurisdiction === name));
  const matchingSync = syncViews.find(view => 'jurisdiction' in view && view.jurisdiction === name);
  const state: SyncBarState = stoppedView
    ? 'halted'
    : conflictView
      ? 'history-conflict'
      : matchingSync && 'jurisdiction' in matchingSync
        ? matchingSync.state
        : 'synced';
  const isActivelyCatchingUp = matchingSync?.state === 'syncing' || matchingSync?.state === 'stalled';
  const through = isActivelyCatchingUp ? matchingSync.through : head;
  const target = isActivelyCatchingUp ? matchingSync.target : Math.max(head, finalizedRoot ?? 0);
  const detail = stoppedView
    ? stoppedView.error
    : conflictView
      ? `History conflict reported for ${name}`
      : matchingSync?.state === 'silent' || matchingSync?.state === 'halted'
        ? (matchingSync.reason ?? undefined)
        : undefined;
  return {
    through,
    target,
    startBlock: isActivelyCatchingUp ? (matchingSync.startBlock ?? 0) : 0,
    finalizedRoot: finalizedRoot ?? (isActivelyCatchingUp ? matchingSync.finalizedRoot : undefined),
    state,
    detail,
  };
}

export type JurisdictionSyncBarProps = Readonly<{
  name: string;
  through: number;
  target: number;
  startBlock?: number | undefined;
  finalizedRoot?: number | undefined;
  state: SyncBarState;
  detail?: string | undefined;
  testId?: string | undefined;
}>;

const clampPct = (value: number): number => Math.min(100, Math.max(0, Math.round(value)));

export function computeSyncMetrics(
  through: number,
  target: number,
  startBlock = 0,
  finalizedRoot?: number,
): Readonly<{ pct: number; rootPct: number | null; remainingBlocks: number; aheadOfRoot: number }> {
  const safeTarget = Math.max(0, target);
  const safeThrough = Math.max(0, through);
  const safeStart = Math.max(0, Math.min(startBlock, safeTarget));
  const span = safeTarget - safeStart;
  const pct = safeTarget === 0
    ? 100
    : span <= 0
      ? (safeThrough >= safeTarget ? 100 : 0)
      : clampPct(((safeThrough - safeStart) / span) * 100);
  const rootPct = finalizedRoot === undefined || safeTarget === 0
    ? null
    : span <= 0
      ? (finalizedRoot >= safeTarget ? 100 : 0)
      : clampPct(((Math.max(0, finalizedRoot) - safeStart) / span) * 100);
  return {
    pct,
    rootPct,
    remainingBlocks: Math.max(0, safeTarget - safeThrough),
    aheadOfRoot: finalizedRoot !== undefined ? Math.max(0, safeThrough - finalizedRoot) : 0,
  };
}

export function JurisdictionSyncBar({
  name,
  through,
  target,
  startBlock = 0,
  finalizedRoot,
  state,
  detail,
  testId,
}: JurisdictionSyncBarProps) {
  if (state === 'starting') {
    return (
      <div className="jsync" data-state={state} data-testid={testId ?? `sync-bar-${name}`}>
        <div className="jsync-head">
          <strong>{name}</strong>
          <span className="jsync-status">{nodeMessages.starting}</span>
        </div>
      </div>
    );
  }
  // Only the drain probe can finish sync. Even at target, the last frame may still be pending.
  const checking = checkingSavedProgress(through, finalizedRoot);
  if ((state === 'syncing' || state === 'stalled') && (checking || through >= target)) {
    const phase = checking ? 'Checking saved progress' : 'Finishing sync';
    return (
      <div className="jsync" data-state={state} data-testid={testId ?? `sync-bar-${name}`}>
        <div className="jsync-head">
          <strong>{name}</strong>
          <span className="jsync-status">{state === 'stalled' ? 'Stalled' : phase}</span>
        </div>
        <div className="jsync-meta num">
          <span>{checking ? `Saved #${finalizedRoot?.toLocaleString('en-US')}` : `Scanned #${through.toLocaleString('en-US')}`}</span>
          <span>Target #{target.toLocaleString('en-US')}</span>
        </div>
        {detail ? <p className="jsync-detail">{detail}</p> : null}
      </div>
    );
  }
  const { pct, rootPct, remainingBlocks, aheadOfRoot } = computeSyncMetrics(through, target, startBlock, finalizedRoot);
  const isErrorState = state === 'history-conflict' || state === 'silent' || state === 'halted';
  // Rounding must not report completion while blocks are still outstanding.
  const fillPct = isErrorState ? 0 : remainingBlocks > 0 ? Math.min(99, pct) : pct;
  const statusLabel = state === 'synced'
    ? 'Watching'
    : state === 'stalled'
      ? 'Stalled'
      : state === 'silent'
        ? 'Unreachable'
        : state === 'halted'
          ? 'Stopped'
          : state === 'history-conflict'
            ? 'Conflict'
            : fillPct > 0 ? `${fillPct}%` : 'Syncing';

  return (
    <div className="jsync" data-state={state} data-testid={testId ?? `sync-bar-${name}`}>
      <div className="jsync-head">
        <strong>{name}</strong>
        <span className="num jsync-status">{statusLabel}</span>
      </div>
      <div
        className="jsync-track"
        role="progressbar"
        aria-label={`${name} sync progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={fillPct}
      >
        {fillPct > 0 ? <i className="jsync-fill" style={{ width: `${fillPct}%` }} /> : null}
        {!isErrorState && rootPct !== null && rootPct > 0 && rootPct < 100 ? (
          <b className="jsync-root-mark" style={{ left: `${rootPct}%` }} title={`Confirmed #${finalizedRoot?.toLocaleString('en-US')}`} />
        ) : null}
      </div>
      <div className="jsync-meta num">
        <span>
          {finalizedRoot !== undefined ? `Confirmed #${finalizedRoot.toLocaleString('en-US')} · ` : ''}
          {state === 'synced'
            ? `Watched #${through.toLocaleString('en-US')}`
            : `Scanned #${through.toLocaleString('en-US')} / Target #${target.toLocaleString('en-US')}`}
        </span>
        <span>
          {state === 'synced'
            ? 'No active catch-up'
            : isErrorState
              ? statusLabel
              : remainingBlocks > 0 ? `${remainingBlocks.toLocaleString('en-US')} blocks left` : 'Catch-up complete'}
          {!isErrorState && state !== 'synced' && aheadOfRoot > 0 ? ` · ${aheadOfRoot.toLocaleString('en-US')} ahead of confirmed` : ''}
        </span>
      </div>
      {detail ? <p className="jsync-detail">{detail}</p> : null}
    </div>
  );
}
