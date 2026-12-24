import { useSwapTokenCatalog } from '../runtime/financial/swap-assets/catalog';
import { waitingOrderText, type OrderSide, type WaitingOrder } from '../runtime/financial/waiting-orders';
import { amountInputText } from '../runtime/format';
import { useApp } from '../runtime/store';
import { getTokenMeta } from '../runtime/token-meta';
import { displayEntityName, projectAccountView, useAccountDoc, useEntityCore, type WalletView } from '../runtime/views';
import { Icon } from './Icons';

/** The two sides belong to two Entities of this wallet, each with its own network, tokens and Account. */
function useOrderSide(side: OrderSide, network: string, { names, hubs }: WalletView) {
  const { catalog } = useSwapTokenCatalog(side.entityId, side.signerId, side.jurisdiction);
  const referenceTokens = useEntityCore(side.entityId)?.config.jurisdiction?.usdReferenceTokens;
  const doc = useAccountDoc(side.entityId, side.hubId);
  const meta = getTokenMeta(side.tokenId, catalog);
  return {
    catalog,
    referenceTokens,
    account: doc && projectAccountView(doc, side.entityId, names, hubs, null),
    hub: `${displayEntityName(names, side.hubId)} on ${network}`,
    title: `${meta.verified ? `${amountInputText(side.amount, meta.decimals)} ${meta.symbol}` : '…'} on ${network}`,
  };
}

/** No command takes a signed order back, so the row offers none. */
export function WaitingOrderRow({
  order,
  wallet,
  networkLabel,
  first,
}: {
  order: WaitingOrder;
  wallet: WalletView;
  networkLabel: (stack: string) => string;
  first: boolean;
}) {
  const hideOrder = useApp(s => s.hideOrder);
  const give = useOrderSide(order.give, networkLabel(order.give.jurisdiction), wallet);
  const receive = useOrderSide(order.receive, networkLabel(order.receive.jurisdiction), wallet);
  return (
    <div
      className={`row cross-waiting${first ? ' first' : ''}`}
      data-testid="cross-order-waiting"
      data-order-id={order.orderId}
      data-ended={order.ended}
    >
      <div className="rt">
        <span className="ev-ic swap">
          <Icon name="swap" size={15} />
        </span>
        <span className="tx">
          <span className="t num">
            {give.title} for {receive.title}
          </span>
          <span className="s">{waitingOrderText(order, give, receive)}</span>
        </span>
        <span className="r">
          {order.ended ? (
            <button
              type="button"
              className="btn quiet"
              style={{ fontSize: 12 }}
              onClick={() => hideOrder(order.orderId)}
              data-testid="cross-order-hide"
            >
              Hide
            </button>
          ) : (
            <span className="cross-order-status">
              <span className="cross-order-pulse" aria-hidden="true" />
              <span className="state st-inflight">waiting</span>
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
