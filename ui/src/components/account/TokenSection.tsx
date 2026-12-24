import { useState } from 'react';
import { Icon } from '../Icons';
import { formatMoney, formatSigned } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountTokenView } from '../../runtime/views';
import type { AccountManagePreview } from './ManageSheet';
import type { ManageTab } from './manage-parts';

/** One figure of the Account. While it can be changed, the whole figure opens its form and says so. */
function Figure({ label, value, settled = false, act, onAct }: {
	label: string; value: string; settled?: boolean; act: string; onAct: (() => void) | undefined;
}) {
	const body = (
		<>
			<span className="k sec-k">{label}</span>
			<span className={`v sec-v num${settled ? ' st-settled' : ''}`}>{value}</span>
		</>
	);
	return onAct ? (
		<button type="button" className="anatomy-cell kv interactive" onClick={onAct}>
			{body}
			<span className="link">{act}</span>
		</button>
	) : <div className="anatomy-cell kv">{body}</div>;
}

export function TokenSection({
	token,
	expanded,
	preview = null,
	onQuickAction,
}: {
	token: AccountTokenView;
	expanded: boolean;
	preview?: AccountManagePreview | null;
	onQuickAction?: ((part: ManageTab, tokenId?: number) => void) | undefined;
}) {
	const meta = getTokenMeta(token.tokenId);
	const d = token.derived;
	const money = (value: bigint): string => formatMoney(value, meta.decimals);
	const [details, setDetails] = useState(false);
	const activePreview = preview && preview.amount > 0n ? preview : null;
	const change = activePreview
		? activePreview.kind === 'extend-credit'
			? {
					delta: `${formatSigned(activePreview.amount - d.peerCreditLimit, meta.decimals)} ${meta.symbol}`,
					strip: `If you confirm, your credit line to them: ${money(d.peerCreditLimit)} → ${money(activePreview.amount)} ${meta.symbol}`,
				}
			: activePreview.kind === 'collateral'
				? {
						delta: `+${money(activePreview.netAmount ?? 0n)} ${meta.symbol}`,
						strip: 'If they agree, more collateral for you after the fee:',
					}
				: {
						delta: `${formatSigned(activePreview.amount - d.ownCreditLimit, meta.decimals)} ${meta.symbol}`,
						strip: `If they agree, their credit line to you: ${money(d.ownCreditLimit)} → ${money(activePreview.amount)} ${meta.symbol}`,
					}
		: null;
	const act = (part: ManageTab) => (onQuickAction ? () => onQuickAction(part, token.tokenId) : undefined);
	return (
		<>
			{change ? (
				<div className="what-if-strip fade-in" data-testid="account-what-if">
					{change.strip} <span data-testid="account-what-if-delta">{change.delta}</span>
				</div>
			) : null}
			<div hidden={!expanded}>
				{/* Preserve .kv/.v and exact line labels for E2E bilateral account assertions (e2e-collateral, e2e-production-wallet). */}
				{/* The four figures and the exact ledger below them are all in this one unit. */}
				<p className="note" style={{ margin: '14px 0 0' }}>In {meta.symbol}</p>
				<div className="anatomy-grid" style={{ marginTop: 8, marginBottom: 4 }}>
					<Figure label="Collateral" value={money(d.collateral)} settled={d.collateral > 0n} act="Ask" onAct={act('collateral')} />
					<Figure label="Their credit line to you" value={money(d.ownCreditLimit)} act="Ask" onAct={act('credit')} />
					<Figure label="Your credit line to them" value={money(d.peerCreditLimit)} act="Change" onAct={act('extend')} />
					<div className="anatomy-cell kv">
						<span className="k sec-k">In flight</span>
						<span className={`v sec-v num${(d.outTotalHold ?? 0n) > 0n || (d.inTotalHold ?? 0n) > 0n ? ' st-inflight' : ''}`}>
							{(d.outTotalHold ?? 0n) > 0n || (d.inTotalHold ?? 0n) > 0n ? `${money(d.outTotalHold ?? 0n)} out · ${money(d.inTotalHold ?? 0n)} in` : '0'}
						</span>
					</div>
				</div>
				<button type="button" className="btn quiet" style={{ marginTop: 10 }} onClick={() => setDetails(value => !value)}>
					Exact ledger <Icon name={details ? 'chevronDown' : 'chevronRight'} size={13} />
				</button>
				{details && (
					<div className="fade-in" style={{ marginTop: 6 }}>
						<div className="kv">
							<span className="k">Balance between you · Δ</span>
							<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
								{formatMoney(d.delta, meta.decimals, 6)}
							</span>
						</div>
						<div className="kv">
							<span className="k">Moved by signatures · offdelta</span>
							<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
								{formatMoney(token.delta.offdelta, meta.decimals, 6)}
							</span>
						</div>
						<div className="kv">
							<span className="k">Moved on the network · ondelta</span>
							<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
								{formatMoney(token.delta.ondelta, meta.decimals, 6)}
							</span>
						</div>
						<div className="kv">
							<span className="k">Collateral and both credit lines</span>
							<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
								{formatMoney(d.totalCapacity, meta.decimals, 6)}
							</span>
						</div>
					</div>
				)}
			</div>
		</>
	);
}
