import type { RuntimeAdapterCrossOrder } from '@xln/core/node/api/runtime-adapter/read/cross-order';
import { OPENING_REFUSALS } from '../../runtime/financial/waiting-orders';
import { useAdapterRead } from '../../runtime/hooks';
import { formatClock } from '../../runtime/format';

const labels: Record<RuntimeAdapterCrossOrder['status'], string> = {
  intent: 'Preparing',
  target_prepared: 'Destination prepared',
  resting: 'Open',
  partially_filled: 'Partially filled',
  clear_requested: 'Settlement requested',
  clearing: 'Settling',
  settled: 'Settled locally',
  cancelled: 'Cancelled locally',
};

export function CurrentCrossOrder({ entityId, orderId }: { entityId: string; orderId: string }) {
  const read = useAdapterRead<RuntimeAdapterCrossOrder>(
    `entity/${entityId}/cross-order/${encodeURIComponent(orderId)}`,
  );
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
      {read.error && (read.error.includes('cross order not found')
        // A closed order is forgotten after a while. How it ended stays in the entry below.
        ? <p className="note">This order is no longer open. The entry below keeps how it ended.</p>
        : <p role="alert">Order status unavailable: {read.error}</p>)}
      {read.loading && (
        <p role="status" className="note">
          Reading committed order state…
        </p>
      )}
      {!read.error && read.data && (
        <>
          <h3 data-testid="cross-order-status" aria-live="polite">
            {read.data.openingRefusal ? 'Did not open' : labels[read.data.status]}
          </h3>
          {read.data.openingRefusal && <p className="note">{OPENING_REFUSALS[read.data.openingRefusal]}</p>}
          <p className="note">Updated on this network at {formatClock(read.data.updatedAt)}.</p>
          {read.data.status === 'settled' && <p className="note">Check the destination account for delivery.</p>}
        </>
      )}
    </section>
  );
}
