import { useState } from 'react';
import { Icon } from '../Icons';
import { formatMoney, formatSigned } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountTokenView } from '../../runtime/views';
import type { AccountManagePreview } from './ManageSheet';

export function TokenSection({
	token,
	expanded,
	preview = null,
	onQuickAction,
}: {
	token: AccountTokenView;
	expanded: boolean;
	preview?: AccountManagePreview | null;
	onQuickAction?: ((action: 'extend-credit' | 'collateral' | 'credit', tokenId: number) => void) | undefined;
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
	return (
		<>
			{change ? (
				<div className="what-if-strip fade-in" data-testid="account-what-if">
					{change.strip} <span data-testid="account-what-if-delta">{change.delta}</span>
				</div>
			) : null}
			<div hidden={!expanded}>
				{/* Preserve .kv/.v and exact line labels for E2E bilateral account assertions (e2e-collateral, e2e-production-wallet). */}
				<div className="anatomy-grid" style={{ marginTop: 14, marginBottom: 4 }}>
					<div
						className={`anatomy-cell kv${onQuickAction ? ' interactive' : ''}`}
						role={onQuickAction ? 'button' : undefined}
						tabIndex={onQuickAction ? 0 : undefined}
						onClick={() => onQuickAction?.('collateral', token.tokenId)}
						onKeyDown={event => {
							if (onQuickAction && (event.key === 'Enter' || event.key === ' ')) {
								event.preventDefault();
								onQuickAction('collateral', token.tokenId);
							}
						}}
					>
						<span className="k sec-k">Collateral</span>
						<span className={`v sec-v num${d.collateral > 0n ? ' st-settled' : ''}`}>{money(d.collateral)}</span>
					</div>
					<div
						className={`anatomy-cell kv${onQuickAction ? ' interactive' : ''}`}
						role={onQuickAction ? 'button' : undefined}
						tabIndex={onQuickAction ? 0 : undefined}
						onClick={() => onQuickAction?.('credit', token.tokenId)}
						onKeyDown={event => {
							if (onQuickAction && (event.key === 'Enter' || event.key === ' ')) {
								event.preventDefault();
								onQuickAction('credit', token.tokenId);
							}
						}}
					>
						<span className="k sec-k">Their credit line to you</span>
						<span className="v sec-v num">{money(d.ownCreditLimit)}</span>
					</div>
					<div
						className={`anatomy-cell kv${onQuickAction ? ' interactive' : ''}`}
						role={onQuickAction ? 'button' : undefined}
						tabIndex={onQuickAction ? 0 : undefined}
						onClick={() => onQuickAction?.('extend-credit', token.tokenId)}
						onKeyDown={event => {
							if (onQuickAction && (event.key === 'Enter' || event.key === ' ')) {
								event.preventDefault();
								onQuickAction('extend-credit', token.tokenId);
							}
						}}
					>
						<span className="k sec-k">Your credit line to them</span>
						<span className="v sec-v num">{money(d.peerCreditLimit)}</span>
					</div>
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
