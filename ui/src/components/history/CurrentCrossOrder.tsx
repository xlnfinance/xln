import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { RuntimeAdapterCrossOrder } from '@xln/core/node/api/runtime-adapter/read/cross-order';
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
  const [now, setNow] = useState(Date.now);
  const cutoff = read.data?.status === 'resting' || read.data?.status === 'partially_filled'
    ? read.data.tradingEndsAt
    : undefined;
  const ended = cutoff !== undefined && now >= cutoff;
  // No new frame is required when trading stops. Only refresh this receipt.
  useEffect(() => {
    if (cutoff === undefined || now >= cutoff) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, cutoff - Date.now()));
    return () => clearTimeout(timer);
  }, [cutoff, now]);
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
      {read.error && <p role="alert">Order status unavailable: {read.error}</p>}
      {read.loading && (
        <p role="status" className="note">
          Reading committed order state…
        </p>
      )}
      {!read.error && read.data && (
        <>
          <h3 data-testid="cross-order-status" aria-live="polite">
            {ended ? 'Trading ended' : labels[read.data.status]}
          </h3>
          {ended && (
            <p className="note">
              {read.data.status === 'partially_filled' && 'Partially filled. '}
              Choose “Cancel rest” in <Link to="/swap">Swap</Link> to cancel through the Hub.
              If the Hub doesn’t respond, open a dispute.
            </p>
          )}
          <p className="note">Updated on this network at {formatClock(read.data.updatedAt)}.</p>
          {read.data.status === 'settled' && <p className="note">Check the destination account for delivery.</p>}
        </>
      )}
    </section>
  );
}
