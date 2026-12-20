import { receiveUsdBreakdown } from '../../runtime/financial/receive-capacity';
import { formatAmount, formatLimit, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { usdOf } from '../../runtime/financial/prices';
import { useApp } from '../../runtime/store';
import type { TokenTotals, WalletView } from '../../runtime/views';

type RcpanTotals = Readonly<{
  sendUsd: number;
  receiveUsd: number;
  outRoomUsd: number;
  outCollUsd: number;
  outRiskUsd: number;
  inDebtUsd: number;
  inCollUsd: number;
  inRoomUsd: number;
  holdUsd: number;
  disputedCount: number;
}>;

const summarizeRcpan = (wallet: WalletView, tokenId: number | undefined): RcpanTotals => {
  let outRoomUsd = 0;
  let outCollUsd = 0;
  let outRiskUsd = 0;
  const inbound = receiveUsdBreakdown(wallet.accounts, usdOf, tokenId);
  let holdUsd = 0;
  let disputedCount = 0;

  for (const account of wallet.accounts) {
    if (account.disputed) {
      if (account.dispute !== 'closed' && (tokenId === undefined || account.tokens.some(t => t.tokenId === tokenId))) disputedCount++;
      continue;
    }
    for (const entry of account.tokens) {
      if (tokenId !== undefined && entry.tokenId !== tokenId) continue;
      const d = entry.derived;
      // Holds and allowances consume the position nearest the notch first.
      const outRoom = d.outOwnCredit < d.outCapacity ? d.outOwnCredit : d.outCapacity;
      const out = d.outCapacity - outRoom;
      outRoomUsd += usdOf(entry.tokenId, outRoom);
      outCollUsd += usdOf(entry.tokenId, out < d.outCollateral ? out : d.outCollateral);
      outRiskUsd += usdOf(entry.tokenId, out > d.outCollateral ? out - d.outCollateral : 0n);
      holdUsd += usdOf(entry.tokenId, d.outTotalHold + d.inTotalHold);
    }
  }

  return {
    sendUsd: outRoomUsd + outCollUsd + outRiskUsd,
    ...inbound,
    outRoomUsd,
    outCollUsd,
    outRiskUsd,
    holdUsd,
    disputedCount,
  };
};

const pct = (value: number, total: number): number =>
  total > 0 ? (value / total) * 100 : 0;

/** A single scale for spendable and receivable capacity. The notch marks the current split. */
export function UnifiedCapacityBar({
  wallet,
  token,
}: {
  wallet: WalletView;
  token: TokenTotals | undefined;
}) {
  const proMode = useApp(s => s.proMode);
  const toast = useApp(s => s.toast);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const rcpan = summarizeRcpan(wallet, token?.tokenId);
  const sendUsd = token ? usdOf(token.tokenId, token.sendCapacity) : wallet.usd.sendCapacity;
  const receiveUsd = token ? usdOf(token.tokenId, token.receiveCapacity) : wallet.usd.receiveCapacity;
  const totalSpan = rcpan.sendUsd + rcpan.receiveUsd;
  const outHalfPct = pct(rcpan.sendUsd, totalSpan);
  const inHalfPct = 100 - outHalfPct;

  const fmt = (tokenAmount: bigint | undefined, usdValue: number): string =>
    token && meta && tokenAmount !== undefined
      ? `${formatLimit(tokenAmount, meta.decimals)} ${meta.symbol}`
      : formatUsd(usdValue);

  const exact = (minor: bigint | undefined, usd: number) => meta && minor !== undefined
    ? `${formatAmount(minor, meta.decimals, meta.decimals)} ${meta.symbol}`
    : formatUsd(usd);
  const sendLabel = exact(token?.sendCapacity, sendUsd);
  const ownLabel = exact(token?.accountAvailable, wallet.usd.accountAvailable);
  const unused = token ? token.sendCapacity - token.accountAvailable : undefined;
  const unusedUsd = wallet.usd.sendCapacity - wallet.usd.accountAvailable;
  const includesCredit = unused !== undefined ? unused > 0n : unusedUsd > 0;
  const receiveLabel = fmt(token?.receiveCapacity, receiveUsd);
  const securedLabel = fmt(token?.secured, token ? usdOf(token.tokenId, token.secured) : wallet.usd.secured);
  const riskUsd = token ? usdOf(token.tokenId, token.risk) : wallet.usd.risk;
  const owedUsd = token ? usdOf(token.tokenId, -token.owed) : wallet.usd.owed;

  const copyProofSummary = () => {
    const summary = {
      entityId: wallet.entityId,
      jurisdiction: wallet.jurisdiction,
      frameHeight: wallet.frameHeight,
      securedUsd: Number(wallet.usd.secured.toFixed(2)),
      riskUsd: Number(wallet.usd.risk.toFixed(2)),
      owedUsd: Number(wallet.usd.owed.toFixed(2)),
      accounts: wallet.accounts.map(account => ({
        counterpartyId: account.counterpartyId,
        frameHeight: account.frameHeight,
        disputed: account.disputed,
      })),
    };
    void navigator.clipboard?.writeText(JSON.stringify(summary, null, 2)).then(
      () => toast('Verifiable state summary copied'),
      () => toast('Could not copy proof summary'),
    );
  };

  return (
    <div className="unified-capacity rcpan-panel" data-testid="unified-capacity-bar">
      <details className="capacity-breakdown">
        <summary>
          <span className="unified-capacity-head">
            <span className="unified-capacity-metric" data-testid="home-send-capacity">
              Send ↗ <strong className="num" data-testid="home-available">{sendLabel}</strong>
            </span>
            {proMode && <span className="rcpan-tag" data-testid="rcpan-xray-tag">RCPAN · Δ</span>}
            <span className="unified-capacity-metric right">
              ↙ Receive <strong className="num" data-testid="home-receive-capacity">{receiveLabel}</strong>
            </span>
          </span>
          <span className="rcpan-scale" aria-hidden="true">
            {totalSpan > 0 ? (
              <>
                <span className="rcpan-half out" style={{ width: `${outHalfPct}%` }}>
                  {rcpan.outRoomUsd > 0 ? (
                    <span className="rc-seg rc-room" style={{ width: `${pct(rcpan.outRoomUsd, rcpan.sendUsd)}%` }} />
                  ) : null}
                  {rcpan.outCollUsd > 0 ? (
                    <span className="rc-seg rc-coll" style={{ width: `${pct(rcpan.outCollUsd, rcpan.sendUsd)}%` }} />
                  ) : null}
                  {rcpan.outRiskUsd > 0 ? (
                    <span className="rc-seg rc-risk" style={{ width: `${pct(rcpan.outRiskUsd, rcpan.sendUsd)}%` }} />
                  ) : null}
                </span>
                <i className="rcpan-notch" aria-hidden />
                <span className="rcpan-half in" style={{ width: `${inHalfPct}%` }}>
                  {rcpan.inDebtUsd > 0 ? (
                    <span className="rc-seg rc-debt" style={{ width: `${pct(rcpan.inDebtUsd, rcpan.receiveUsd)}%` }} />
                  ) : null}
                  {rcpan.inCollUsd > 0 ? (
                    <span className="rc-seg rc-coll" style={{ width: `${pct(rcpan.inCollUsd, rcpan.receiveUsd)}%` }} />
                  ) : null}
                  {rcpan.inRoomUsd > 0 ? (
                    <span className="rc-seg rc-room" style={{ width: `${pct(rcpan.inRoomUsd, rcpan.receiveUsd)}%` }} />
                  ) : null}
                </span>
              </>
            ) : (
              <span className="rc-seg rc-empty" style={{ width: '100%' }} />
            )}
          </span>
          {includesCredit && <span className="note">Sending can use credit</span>}
        </summary>
        <div className="balance-sheet-strip" aria-label="Send breakdown">
          <div className="bs-cell">
            <span className="bs-k">Own funds</span>
            <strong className="bs-v num" data-testid="home-own-funds">{ownLabel}</strong>
          </div>
          <div className="bs-cell">
            <span className="bs-k">Unused credit</span>
            <strong className="bs-v num" data-testid="home-credit">{exact(unused, unusedUsd)}</strong>
          </div>
        </div>
        <p className="note">Unused credit lets you borrow. Incoming payments share one credit limit per account.</p>
      </details>
      <div className="rcpan-security-strip" aria-label="Security posture">
        {((token?.secured ?? wallet.usd.secured) > 0 || proMode) && (
          <span className="sec-chip secured">
            <i className="sw c-coll" />
            {proMode ? 'Secured' : 'Backed in Jurisdiction'} <b className="num">{securedLabel}</b>
          </span>
        )}
        {riskUsd > 0 ? (
          <span className="sec-chip risk">
            <i className="sw c-risk" />
            Unsecured <b className="num" data-testid="home-credit-note">{fmt(token?.risk, riskUsd)}</b>
          </span>
        ) : null}
        {owedUsd > 0 ? (
          <span className="sec-chip debt">
            <i className="sw c-debt" />
            You owe <b className="num">{fmt(token ? -token.owed : undefined, owedUsd)}</b>
          </span>
        ) : null}
        {rcpan.holdUsd > 0 ? (
          <span className="sec-chip hold">
            <i className="sw c-hold" />
            {proMode ? 'HTLC in flight' : 'In flight'} <b className="num">{formatUsd(rcpan.holdUsd)}</b>
          </span>
        ) : null}
        {rcpan.disputedCount > 0 ? (
          <span className="sec-chip dispute" role="status">
            <i className="sw c-dispute" />
            {rcpan.disputedCount} disputed
          </span>
        ) : null}
        {proMode ? (
          <>
            <span className="sec-chip xray" data-testid="rcpan-xray-frame">
              Frame <b className="num">#{wallet.frameHeight}</b> · {wallet.accounts.length} signed
            </span>
            <button
              type="button"
              className="sec-chip xray-btn"
              onClick={copyProofSummary}
              data-testid="rcpan-copy-proof"
            >
              Copy proof
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
