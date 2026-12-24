import { useMemo, useState } from 'react';
import type { RuntimeAdapterSwapHistoryPage } from '@xln/core/node/api/runtime-adapter/types';
import { useAdapterRead } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { formatExactMoney } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { cancelledByOwner, closeReasonText } from '../../runtime/financial/outcomes';
import { displayEntityName } from '../../runtime/views';
import { HistoryError } from './HistoryError';
import { entityChoice } from '../choices';
import { CopyId } from '../CopyId';
import { Loading } from '../Loading';
import { Picker } from '../Picker';

type HistoryPage = Omit<RuntimeAdapterSwapHistoryPage, 'nextCursor'> & { nextCursor: string | null };
type Order = HistoryPage['items'][number];
const amount = (value: bigint | null, tokenId: number): string => {
  if (value === null) return 'Not recorded';
  const token = getTokenMeta(tokenId);
  return `${formatExactMoney(value, token.decimals)} ${token.symbol}`;
};

function OrderRecord({ order }: { order: Order }) {
  const proMode = useApp(s => s.proMode);
  const filled = order.resolves.reduce((sum, fill) => sum + fill.giveAmount, 0n);
  return <details className="card" data-testid="swap-history-order">
    <summary>
      <strong>{getTokenMeta(order.giveTokenId).symbol} → {getTokenMeta(order.wantTokenId).symbol}</strong>
      <span className="note"> · {order.closed ? 'Closed' : order.cancelRequested ? 'Cancellation requested' : 'Open'} · {order.resolves.length} {order.resolves.length === 1 ? 'trade' : 'trades'}</span>
    </summary>
    <div className="kv"><span className="k">Requested</span><span className="v num">{amount(order.originalGiveAmount, order.giveTokenId)} → {amount(order.originalWantAmount, order.wantTokenId)}</span></div>
    {order.liveGiveAmount !== null && <div className="kv"><span className="k">Remaining</span><span className="v num">{amount(order.liveGiveAmount, order.giveTokenId)}</span></div>}
    {order.resolves.map((fill, index) => <div key={`${fill.height}:${index}`} className="card">
      <div className="caps">{fill.cancelRemainder && filled < order.originalGiveAmount ? 'Remainder cancelled' : 'Trade'}{proMode ? ` · frame #${fill.height}` : ''}</div>
      <div className="kv"><span className="k">Gave</span><span className="v num" data-field="gave" data-amount={fill.giveAmount.toString()}>{amount(fill.giveAmount, order.giveTokenId)}</span></div>
      <div className="kv"><span className="k">Received</span><span className="v num" data-field="received" data-amount={fill.wantAmount.toString()}>{amount(fill.wantAmount, order.wantTokenId)}</span></div>
      {fill.feeAmount > 0n && <div className="kv"><span className="k">Fee</span><span className="v num" data-field="fee" data-amount={fill.feeAmount.toString()}>{amount(fill.feeAmount, order.wantTokenId)}</span></div>}
      {fill.comment && <p className="note">{cancelledByOwner(fill.comment) ? 'You cancelled it.' : closeReasonText(fill.comment)}</p>}
    </div>)}
    {order.resolves.length === 0 && <p className="note">Nothing was traded.</p>}
    <div className="kv"><span className="k">Order</span><CopyId value={order.offerId} label="Order ID" /></div>
    {proMode && <p className="note">Account frames #{order.createdHeight}–{order.lastUpdatedHeight}. Executed amounts come from stored records; requested amounts are not fills.</p>}
  </details>;
}

function AccountOrders({ entityId, accountId }: { entityId: string; accountId: string }) {
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const cursor = cursors.at(-1) ?? null;
  const query = useMemo(() => ({ limit: 25, ...(cursor ? { cursor } : {}) }), [cursor]);
  const read = useAdapterRead<HistoryPage>(`entity/${entityId}/account/${accountId}/swap-history`, query);
  return <div>
    {read.error && <HistoryError message={read.error} retry={read.refresh} />}
    {read.loading && <Loading rows={3} label="Reading account history…" />}
    {!read.loading && !read.error && read.data?.items.length === 0 && <p className="note">No orders on this account.</p>}
    {!read.error && read.data?.items.map(order => <OrderRecord key={order.offerId} order={order} />)}
    <div className="actions">
      {cursors.length > 1 && <button className="btn quiet" disabled={read.loading} onClick={() => setCursors(values => values.slice(0, -1))}>Newer orders</button>}
      {read.data?.nextCursor && <button className="btn quiet" disabled={read.loading || Boolean(read.error)} onClick={() => {
        const next = read.data?.nextCursor;
        if (next && !cursors.includes(next)) setCursors(values => [...values, next]);
      }}>Earlier orders</button>}
    </div>
  </div>;
}

export function SwapHistory({ entityId, accountIds, names }: { entityId: string; accountIds: readonly string[]; names: Map<string, string> }) {
  const [chosen, setChosen] = useState('');
  const accountId = accountIds.includes(chosen) ? chosen : accountIds[0];
  return <section aria-label="Swap history">
    {accountId ? <>
      <div className="field">
        <span className="field-label">Account</span>
        <Picker label="Account" testId="swap-history-account" value={accountId} onChange={setChosen}
          choices={accountIds.map(id => entityChoice({ entityId: id, label: displayEntityName(names, id), isHub: true }))} />
      </div>
      <AccountOrders key={`${entityId}:${accountId}`} entityId={entityId} accountId={accountId} />
    </> : <p className="note">Open an account to trade.</p>}
  </section>;
}
