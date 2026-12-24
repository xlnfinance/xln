import type { OwnOrder } from '../runtime/financial/own-orders';
import { amountInputText, formatMoment } from '../runtime/format';
import { useApp } from '../runtime/store';
import { getTokenMeta } from '../runtime/token-meta';
import { HubSilence, useHubSilent } from './HubSilence';
import { Icon } from './Icons';

/** No command takes back an order that the hub has not signed, so that row offers no Cancel. */
export function OwnOrderRow({
  order,
  entityId,
  hub,
  first,
  sending,
  onCancel,
}: {
  order: OwnOrder;
  entityId: string;
  hub: string;
  first: boolean;
  sending: boolean;
  onCancel: () => void;
}) {
  const commandReady = useApp(s => s.commandReady);
  const waitsSince = order.unsignedSince ?? order.cancelSince;
  const silent = useHubSilent(waitsSince);
  const canceling = sending || (order.cancelSince !== null && !silent);
  const give = getTokenMeta(order.giveTokenId);
  const want = getTokenMeta(order.wantTokenId);
  return (
    <div className={`row${first ? ' first' : ''}`} data-testid="swap-offer-row" data-waiting={waitsSince !== null}>
      <div className="rt">
        <span className="ev-ic swap">
          <Icon name="swap" size={15} />
        </span>
        <span className="tx">
          <span className="t num">
            {amountInputText(order.giveAmount, give.decimals)} {give.symbol} for{' '}
            {amountInputText(order.wantAmount, want.decimals)} {want.symbol}
          </span>
          <span className="s">
            {order.unsignedSince !== null
              ? `Waiting for ${hub} since ${formatMoment(order.unsignedSince)}. The order opens when it answers.`
              : order.cancelSince !== null
                ? `Cancel sent at ${formatMoment(order.cancelSince)}, waiting for ${hub}.`
                : `with ${hub}`}
            {silent ? <HubSilence entityId={entityId} hubId={order.counterpartyId} hub={hub} /> : null}
          </span>
        </span>
        <span className="r">
          <span className="state st-inflight">
            {order.unsignedSince !== null ? 'waiting' : order.cancelSince !== null ? 'canceling' : 'open'}
          </span>
          {order.unsignedSince === null ? (
            <div>
              <button
                type="button"
                className="btn quiet"
                style={{ fontSize: 12 }}
                disabled={!commandReady || canceling}
                onClick={onCancel}
                data-testid="swap-offer-cancel"
              >
                {canceling ? 'Canceling…' : 'Cancel'}
              </button>
            </div>
          ) : null}
        </span>
      </div>
    </div>
  );
}
