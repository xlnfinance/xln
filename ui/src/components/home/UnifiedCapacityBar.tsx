import { formatLimit, formatUsd } from '../../runtime/format';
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
  let inDebtUsd = 0;
  let inCollUsd = 0;
  let inRoomUsd = 0;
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
      const inRoom = d.inPeerCredit < d.inCapacity ? d.inPeerCredit : d.inCapacity;
      const out = d.outCapacity - outRoom;
      const incoming = d.inCapacity - inRoom;
      outRoomUsd += usdOf(entry.tokenId, outRoom);
      outCollUsd += usdOf(entry.tokenId, out < d.outCollateral ? out : d.outCollateral);
      outRiskUsd += usdOf(entry.tokenId, out > d.outCollateral ? out - d.outCollateral : 0n);
      inDebtUsd += usdOf(entry.tokenId, incoming > d.inCollateral ? incoming - d.inCollateral : 0n);
      inCollUsd += usdOf(entry.tokenId, incoming < d.inCollateral ? incoming : d.inCollateral);
      inRoomUsd += usdOf(entry.tokenId, inRoom);
      holdUsd += usdOf(entry.tokenId, d.outTotalHold + d.inTotalHold);
    }
  }

  return {
    sendUsd: outRoomUsd + outCollUsd + outRiskUsd,
    receiveUsd: inDebtUsd + inCollUsd + inRoomUsd,
    outRoomUsd,
    outCollUsd,
    outRiskUsd,
    inDebtUsd,
    inCollUsd,
    inRoomUsd,
    holdUsd,
    disputedCount,
  };
};

const pct = (value: number, total: number): number =>
  total > 0 ? (value / total) * 100 : 0;

/**
 * Luminous XLN RCPAN bilateral scale (−L_left ≤ Δ ≤ C + L_right): renders
 * outbound spendable capacity (credit room, collateral, at-risk) and inbound
 * receive capacity (debt, collateral, room) around a live illuminated Δ notch,
 * paired with a compact security-posture ribbon.
 */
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

  const sendLabel = fmt(token?.sendCapacity, sendUsd);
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
      <div className="unified-capacity-head">
        <span className="unified-capacity-metric">
          <i className="sw c-coll" />
          Can send <strong className="num">{sendLabel}</strong>
        </span>
        {proMode ? (
          <span
            className="rcpan-tag"
            title="Bilateral RCPAN state-channel capacity scale (−L_left ≤ Δ ≤ C + L_right)"
            data-testid="rcpan-xray-tag"
          >
            RCPAN · Δ
          </span>
        ) : (
          <span className="rcpan-tag simple" title="Instant send and receive balance capacity">
            Payment capacity
          </span>
        )}
        <span className="unified-capacity-metric right">
          Can receive <strong className="num">{receiveLabel}</strong>
          <i className="sw c-room" />
        </span>
      </div>

      <div
        className="rcpan-scale"
        role="img"
        aria-label={`Can send ${sendLabel}, can receive ${receiveLabel}`}
      >
        {totalSpan > 0 ? (
          <>
            <div className="rcpan-half out" style={{ width: `${outHalfPct}%` }}>
              {rcpan.outRoomUsd > 0 ? (
                <span className="rc-seg rc-room" style={{ width: `${pct(rcpan.outRoomUsd, rcpan.sendUsd)}%` }} />
              ) : null}
              {rcpan.outCollUsd > 0 ? (
                <span className="rc-seg rc-coll" style={{ width: `${pct(rcpan.outCollUsd, rcpan.sendUsd)}%` }} />
              ) : null}
              {rcpan.outRiskUsd > 0 ? (
                <span className="rc-seg rc-risk" style={{ width: `${pct(rcpan.outRiskUsd, rcpan.sendUsd)}%` }} />
              ) : null}
            </div>
            <i className="rcpan-notch" aria-hidden />
            <div className="rcpan-half in" style={{ width: `${inHalfPct}%` }}>
              {rcpan.inDebtUsd > 0 ? (
                <span className="rc-seg rc-debt" style={{ width: `${pct(rcpan.inDebtUsd, rcpan.receiveUsd)}%` }} />
              ) : null}
              {rcpan.inCollUsd > 0 ? (
                <span className="rc-seg rc-coll" style={{ width: `${pct(rcpan.inCollUsd, rcpan.receiveUsd)}%` }} />
              ) : null}
              {rcpan.inRoomUsd > 0 ? (
                <span className="rc-seg rc-room" style={{ width: `${pct(rcpan.inRoomUsd, rcpan.receiveUsd)}%` }} />
              ) : null}
            </div>
          </>
        ) : (
          <span className="rc-seg rc-empty" style={{ width: '100%' }} />
        )}
      </div>

      <div className="rcpan-security-strip" aria-label="Security posture">
        <span className="sec-chip secured">
          <i className="sw c-coll" />
          {proMode ? 'Secured' : 'Backed in Jurisdiction'} <b className="num">{securedLabel}</b>
        </span>
        {riskUsd > 0 && proMode ? (
          <span className="sec-chip risk">
            <i className="sw c-risk" />
            At risk <b className="num">{fmt(token?.risk, riskUsd)}</b>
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
      {riskUsd > 0 && !proMode ? (
        <p className="note" data-testid="home-credit-note">
          {fmt(token?.risk, riskUsd)} of your balance depends on others repaying you. No collateral covers this amount.
        </p>
      ) : null}
      {!proMode && (
        <details className="disclosure">
          <summary>How do these limits work?</summary>
          <p className="note">“Available to send” adds unused credit to your own available funds. Your balance excludes unused credit. You owe what you borrow.</p>
          <p className="note">“Can receive” is room for incoming payments. A hub routes payments between wallets. The credit you give it limits how much it can owe you without collateral.</p>
          <p className="note">“Backed in Jurisdiction” is the part covered by locked funds if the other side stops paying.</p>
        </details>
      )}
    </div>
  );
}
