import { useMemo, useState } from 'react';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapterReadQuery } from '@xln/core/node/api/runtime-adapter/types';
import { batchMatches, batchPlace, batchRow, chainBatches, type BatchRow } from '../../runtime/financial/batches';
import { KINDS, type ActivityFilters } from '../../runtime/financial/activity-filters';
import { useMovements } from '../../runtime/financial/movements';
import { useChainRead } from '../../runtime/hooks';
import type { WalletView } from '../../runtime/views';
import { awaitsOwnReveal } from '../GasNotice';
import { Loading } from '../Loading';
import { batchItems, heldBatch } from '../PendingBatch';
import { ActivityRow } from './ActivityRow';
import { HistoryError } from './HistoryError';

const TYPES = KINDS.find(kind => kind.id === 'onchain')?.types ?? [];

/** The signed J-batch that the network has not carried out. Its fate stands in the state of the Entity, not in the history. */
export function sentRow(wallet: WalletView, failure: JGasCheck['failure'] | undefined): BatchRow | null {
  const sent = wallet.frame?.activeEntity?.core?.jBatchState?.sentBatch;
  if (!sent) return null;
  const network = wallet.jurisdiction;
  const fate = sent.terminalFailure
    ? { tone: 'failed' as const, state: 'failed', detail: 'Another J-batch of this wallet went out instead. None of this was done. Open J-batch to decide.' }
    : failure?.final || failure?.refused
      ? { tone: 'failed' as const, state: 'refused', detail: 'The network refused it. Open J-batch to sign it again or to remove it.' }
      : { tone: 'inflight' as const, detail: '', state: awaitsOwnReveal(failure ?? undefined) ? heldBatch(failure?.signed === true, network).title : 'confirming' };
  return batchRow({
    id: `batch:sent:${sent.entityNonce}`, title: 'Your J-batch', ...fate, height: wallet.frameHeight, timestamp: sent.firstSubmittedAt,
    txHash: sent.txHash ?? null, events: [], network, block: null, nonce: sent.entityNonce,
    lines: batchItems(sent.batch, wallet).map(({ act, how }) => `${act} ${how}`), items: [],
  });
}

/** Every J-batch and every transaction of the network that touched this Entity. It has its own pages: a busy Account must not push a batch out. */
export function useChainHistory(entityId: string | null, wallet: WalletView, accountIds: readonly string[], filters: ActivityFilters, time: RuntimeAdapterReadQuery) {
  const [pages, setPages] = useState<{ time: RuntimeAdapterReadQuery; cursors: number[] }>({ time, cursors: [] });
  // Another time range starts from its newest page.
  const cursors = pages.time === time ? pages.cursors : [];
  const before = cursors.at(-1);
  const query = useMemo(() => ({ ...time, ...(before === undefined ? {} : { beforeHeight: before }), scanLimit: 1000 }), [time, before]);
  const { movements, loading, marksLoading, error, marksError, refresh, nextBeforeHeight, partial } = useMovements(entityId, TYPES, 500, accountIds, query);
  const waits = Boolean(wallet.frame?.activeEntity?.core?.jBatchState?.sentBatch);
  const failure = useChainRead<JGasCheck>('j-gas', waits ? entityId : null).data?.failure;
  const rows = useMemo(() => {
    const live = before === undefined ? sentRow(wallet, failure) : null;
    const inTime = live && live.timestamp >= (time.fromTimestamp ?? 0) && live.timestamp <= (time.toTimestamp ?? Infinity) ? [live] : [];
    return [...inTime, ...chainBatches(movements, wallet.names, wallet.jurisdiction)].filter(row => batchMatches(row, filters));
  }, [movements, wallet, failure, filters, time, before]);
  return {
    rows, loading, marksLoading, error, marksError, refresh, partial,
    earlier: nextBeforeHeight === null ? null : () => setPages({ time, cursors: [...cursors, nextBeforeHeight] }),
    newer: cursors.length === 0 ? null : () => setPages({ time, cursors: cursors.slice(0, -1) }),
  };
}

export function OnChain({ history, names, selectedId, filtered, onOpen }: {
  history: ReturnType<typeof useChainHistory>; names: Map<string, string>; selectedId: string | null; filtered: boolean; onOpen: (id: string) => void;
}) {
  const { rows, loading, marksLoading, error, marksError, refresh, partial, earlier, newer } = history;
  return (
    <section className="onchain" aria-labelledby="onchain-title" data-testid="onchain">
      <h2 id="onchain-title" className="desktop-only">On-chain</h2>
      {newer ? <button type="button" className="btn" onClick={newer}>Newer records</button> : null}
      {rows.length > 0 ? (
        <div className="dtable onchain-table">
          {rows.map(row => (
            <ActivityRow key={row.id} testId="onchain-row" movement={{ ...row, note: [row.note, batchPlace(row)].filter(Boolean).join(' · ') }}
              names={names} selected={row.id === selectedId} onClick={() => onOpen(row.id)} />
          ))}
        </div>
      ) : loading || (filtered && marksLoading) ? <Loading rows={4} label="Loading on-chain history…" /> : error ? null : (
        <p className="activity-none note">
          {earlier ? 'Nothing in these records. Earlier ones may still have it.' : filtered ? 'No J-batch passes these filters.' : 'Nothing on-chain yet.'}
        </p>
      )}
      {!earlier && partial && !loading && !error ? <p className="note">Earlier activity is unavailable on this device.</p> : null}
      {earlier ? <button type="button" className="btn" onClick={earlier} disabled={loading || Boolean(error)} data-testid="onchain-more">Earlier records</button> : null}
      {error || marksError ? <HistoryError message={error ?? marksError ?? ''} retry={refresh} /> : null}
    </section>
  );
}
