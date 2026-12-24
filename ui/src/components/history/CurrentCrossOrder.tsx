import type { RuntimeAdapterCrossOrder } from '@xln/core/node/api/runtime-adapter/read/cross-order';
import { OPENING_REFUSALS, unopenedOrder } from '../../runtime/financial/waiting-orders';
import { useAdapterRead } from '../../runtime/hooks';
import { useEntityCore } from '../../runtime/views';
import { formatClock } from '../../runtime/format';
import { Loading } from '../Loading';

const labels: Record<RuntimeAdapterCrossOrder['status'], string> = {
  intent: 'Preparing',
  target_prepared: 'The other side is ready',
  resting: 'Open',
  partially_filled: 'Partially filled',
  clear_requested: 'Closing',
  clearing: 'Settling',
  settled: 'Settled on your side',
  cancelled: 'Cancelled on your side',
};

export function CurrentCrossOrder({ entityId, orderId }: { entityId: string; orderId: string }) {
  const read = useAdapterRead<RuntimeAdapterCrossOrder>(
    `entity/${entityId}/cross-order/${encodeURIComponent(orderId)}`,
  );
  const core = useEntityCore(entityId);
  const unopened = read.error?.includes('cross order not found') && core ? unopenedOrder(core, orderId) : null;
  return (
    <section
      aria-label="Current cross-network order"
      data-testid="cross-order-current"
      data-order-id={orderId}
      data-entity-id={entityId}
      data-status={read.data?.status}
      data-runtime-height={read.data?.runtimeHeight}
    >
      <div className="caps">Current order status</div>
      {unopened && (
        <>
          <h3 data-testid="cross-order-status" aria-live="polite">{unopened.title}</h3>
          <p className="note">{unopened.text}</p>
        </>
      )}
      {read.error && !read.error.includes('cross order not found') && <p role="alert">Order status unavailable: {read.error}</p>}
      {(read.loading || (read.error?.includes('cross order not found') && !core)) && <Loading label="Reading the order…" />}
      {!read.error && read.data && (
        <>
          <h3 data-testid="cross-order-status" aria-live="polite">
            {read.data.openingRefusal ? 'Did not open' : labels[read.data.status]}
          </h3>
          {read.data.openingRefusal && <p className="note">{OPENING_REFUSALS[read.data.openingRefusal]}</p>}
          <p className="note">Updated on this network at {formatClock(read.data.updatedAt)}.</p>
          {read.data.status === 'settled' && <p className="note">Look for the money in your account on the other network.</p>}
        </>
      )}
    </section>
  );
}
