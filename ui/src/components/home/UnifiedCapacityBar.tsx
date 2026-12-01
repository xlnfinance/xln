import { formatAmount, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { usdOf } from '../../runtime/financial/prices';
import type { TokenTotals, WalletView } from '../../runtime/views';

/**
 * Single unified capacity bar: shows outbound spendable capacity (secured
 * collateral + available credit) alongside inbound receive capacity on one scale.
 */
export function UnifiedCapacityBar({
  wallet,
  token,
}: {
  wallet: WalletView;
  token: TokenTotals | undefined;
}) {
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const sendUsd = token ? usdOf(token.tokenId, token.sendCapacity) : wallet.usd.sendCapacity;
  const receiveUsd = token ? usdOf(token.tokenId, token.receiveCapacity) : wallet.usd.receiveCapacity;
  const securedUsd = token ? usdOf(token.tokenId, token.secured) : wallet.usd.secured;
  const totalUsd = sendUsd + receiveUsd;
  const sendPct = totalUsd > 0 ? Math.max(4, Math.min(96, Math.round((sendUsd / totalUsd) * 100))) : 50;
  const securedPct =
    totalUsd > 0 ? Math.max(0, Math.min(sendPct, Math.round((securedUsd / totalUsd) * 100))) : 0;
  const creditPct = Math.max(0, sendPct - securedPct);
  const receivePct = Math.max(0, 100 - sendPct);

  const sendLabel =
    token && meta
      ? `${formatAmount(token.sendCapacity, meta.decimals, Math.min(2, meta.decimals))} ${meta.symbol}`
      : formatUsd(sendUsd);
  const receiveLabel =
    token && meta
      ? `${formatAmount(token.receiveCapacity, meta.decimals, Math.min(2, meta.decimals))} ${meta.symbol}`
      : formatUsd(receiveUsd);

  return (
    <div className="unified-capacity" data-testid="unified-capacity-bar">
      <div className="unified-capacity-head">
        <span className="unified-capacity-metric">
          <i className="sw c-coll" />
          Can send <strong className="num">{sendLabel}</strong>
        </span>
        <span className="unified-capacity-metric right">
          Can receive <strong className="num">{receiveLabel}</strong>
          <i className="sw c-room" />
        </span>
      </div>
      <div className="unified-capacity-track" role="img" aria-label={`Send ${sendLabel}, receive ${receiveLabel}`}>
        {totalUsd > 0 ? (
          <>
            {securedPct > 0 ? <span className="uc-seg uc-secured" style={{ width: `${securedPct}%` }} /> : null}
            {creditPct > 0 ? <span className="uc-seg uc-credit" style={{ width: `${creditPct}%` }} /> : null}
            {receivePct > 0 ? <span className="uc-seg uc-receive" style={{ width: `${receivePct}%` }} /> : null}
          </>
        ) : (
          <span className="uc-seg uc-empty" style={{ width: '100%' }} />
        )}
      </div>
    </div>
  );
}
