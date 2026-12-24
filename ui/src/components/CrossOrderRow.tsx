import { useState } from 'react';
import { useCancelRequests } from '../runtime/financial/cancel-requests';
import type { CrossOrderView } from '../runtime/financial/swap';
import { useSwapTokenCatalog } from '../runtime/financial/swap-assets/catalog';
import type { OrderSide } from '../runtime/financial/waiting-orders';
import { amountInputText, formatMoment } from '../runtime/format';
import { useApp } from '../runtime/store';
import { getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs } from '../runtime/tx';
import { displayEntityName } from '../runtime/views';
import { FailedSwapClaim } from './GasNotice';
import { HubSilence, useHubSilent } from './HubSilence';
import { Icon } from './Icons';

/** Each leg has its own network, so the same token id can name two different tokens. */
function useLegText({ entityId, signerId, jurisdiction, tokenId, amount }: OrderSide, network: string): string {
  const { catalog } = useSwapTokenCatalog(entityId, signerId, jurisdiction);
  const { verified, decimals, symbol } = getTokenMeta(tokenId, catalog);
  return `${verified ? `${amountInputText(amount, decimals)} ${symbol}` : '…'} on ${network}`;
}

export function CrossOrderRow({
  order,
  names,
  networkLabel,
  first,
}: {
  order: CrossOrderView;
  names: Map<string, string>;
  networkLabel: (stack: string) => string;
  first: boolean;
}) {
  const { orderId, give, receive } = order;
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const askedAt = useCancelRequests(s => s.askedAt[orderId]);
  const [sending, setSending] = useState(false);
  const giveText = useLegText(give, networkLabel(give.jurisdiction));
  const receiveText = useLegText(receive, networkLabel(receive.jurisdiction));
  const closingSince = order.closingSince ?? askedAt ?? null;
  const silent = useHubSilent(closingSince);
  const closing = sending || (closingSince !== null && !silent);
  const hub = displayEntityName(names, give.hubId);

  /**
   * An order has one close: the hub pays the traded part and frees the rest. Only the hub knows what was traded, so
   * neither button may depend on this wallet's copy.
   */
  const close = async (): Promise<void> => {
    setSending(true);
    try {
      await sendEntityTxs(give.entityId, give.signerId, [
        { type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } },
      ]);
      useCancelRequests.getState().ask(orderId);
      toast('Close requested. The hub pays what was traded and frees the rest.', 'info', `order:${orderId}`);
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`row${first ? ' first' : ''}`} data-testid="cross-order-row" data-order-id={orderId}>
      <div className="rt">
        <span className="ev-ic swap">
          <Icon name="swap" size={15} />
        </span>
        <span className="tx">
          <span className="t num">
            {giveText} for {receiveText}
          </span>
          <span className="s">
            {closingSince === null
              ? 'How much was traded is known when the order closes.'
              : `Closing since ${formatMoment(closingSince)}, waiting for ${hub}. It pays what was traded and frees the rest.`}
            {silent ? <HubSilence entityId={give.entityId} hubId={give.hubId} hub={hub} /> : null}
          </span>
        </span>
        <span className="r">
          <span className="cross-order-status">
            <span className="cross-order-pulse" aria-hidden="true" />
            <span className="state st-inflight">{closingSince === null ? order.status : 'closing'}</span>
          </span>
          <div>
            <button
              type="button"
              className="btn quiet"
              style={{ fontSize: 12 }}
              title="Take what was traded so far and close the order"
              disabled={!commandReady || closing}
              onClick={() => void close()}
              data-testid="cross-order-clear"
            >
              {closing ? 'Clearing…' : 'Clear'}
            </button>
            <button
              type="button"
              className="btn quiet"
              style={{ fontSize: 12 }}
              title="Give up the rest of the order and close it"
              disabled={!commandReady || closing}
              onClick={() => void close()}
              data-testid="cross-order-cancel-clear"
            >
              Cancel rest
            </button>
          </div>
        </span>
      </div>
      <FailedSwapClaim entityId={receive.entityId} hubId={receive.hubId} orderId={orderId} network={networkLabel(receive.jurisdiction)} />
    </div>
  );
}
