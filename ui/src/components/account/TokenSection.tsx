import { useState } from 'react';
import { DeltaBar, DeltaCaption, Legend } from '../Bars';
import { Icon } from '../Icons';
import { KineticNumber } from '../KineticNumber';
import { TokenIcon } from '../TokenPicker';
import { formatLimit, formatMoney, formatSigned } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountTokenView } from '../../runtime/views';
import type { AccountManagePreview } from './ManageSheet';

export function TokenSection({
	token,
	disputed = false,
	closed = false,
	preview = null,
	onQuickAction,
}: {
	token: AccountTokenView;
	disputed?: boolean;
	closed?: boolean;
	preview?: AccountManagePreview | null;
	onQuickAction?: ((action: 'extend-credit' | 'collateral' | 'credit', tokenId: number) => void) | undefined;
}) {
	const meta = getTokenMeta(token.tokenId);
	const d = token.derived;
	const money = (value: bigint): string => formatMoney(value, meta.decimals);
	const [details, setDetails] = useState(false);
	const hasPreview = Boolean(preview && preview.amount > 0n);
	const activePreview = hasPreview ? preview : null;
	const previewHero = activePreview
		? activePreview.kind === 'extend-credit'
			? {
					value: money(activePreview.amount),
					delta: `${formatSigned(activePreview.amount - d.peerCreditLimit, meta.decimals)} ${meta.symbol}`,
					subtitle: 'what-if · your credit line',
					strip: `What-if · Credit line to them: ${money(d.peerCreditLimit)} → ${money(activePreview.amount)} ${meta.symbol}`,
				}
			: activePreview.kind === 'collateral'
				? {
						value: money(d.collateral + (activePreview.netAmount ?? 0n)),
						delta: `+${money(activePreview.netAmount ?? 0n)} ${meta.symbol}`,
						subtitle: 'what-if · projected collateral',
						strip: `What-if · Requesting ${money(activePreview.amount)} → +${money(activePreview.netAmount ?? 0n)} ${meta.symbol} net collateral`,
					}
				: {
						value: money(activePreview.amount),
						delta: `${formatSigned(activePreview.amount - d.ownCreditLimit, meta.decimals)} ${meta.symbol}`,
						subtitle: 'what-if · their credit line',
						strip: `What-if · Requesting ${money(activePreview.amount)} ${meta.symbol} credit line`,
					}
		: null;
	const subtitle = previewHero
		? previewHero.subtitle
		: token.signed > 0n
			? 'they owe you'
			: token.signed < 0n
				? 'you owe them'
				: 'even';
	const heroValue = previewHero ? previewHero.value : formatSigned(token.signed, meta.decimals);
	return (
		<section className="card" style={{ marginBottom: 14 }} data-testid={`account-lane-${meta.symbol}`}>
			<div className="rt" style={{ marginBottom: 14 }}>
				<TokenIcon tokenId={token.tokenId} />
				<span className="tx">
					<span className="t">{meta.symbol}</span>
					<span className="s">{subtitle}</span>
				</span>
				<span className="r what-if-hero-wrap">
					{previewHero ? (
						<span className="what-if-delta-pill fade-in" data-testid="account-what-if-delta">
							{previewHero.delta}
						</span>
					) : null}
					<span className={`v num display${previewHero ? ' what-if-hero' : ''}`} style={{ fontSize: 22 }}>
						<KineticNumber value={heroValue} />
					</span>
				</span>
			</div>
			<DeltaBar derived={d} tokenId={token.tokenId} />
			{previewHero ? (
				<div className="what-if-strip fade-in" data-testid="account-what-if">
					{previewHero.strip}
				</div>
			) : null}
			{disputed
				? <p role="status">{closed ? 'Account permanently closed after dispute. The settlement returned funds to your reserve.' : 'Account frozen by dispute. Sending and receiving are unavailable.'}</p>
				: <DeltaCaption derived={d} format={value => formatLimit(value, meta.decimals)} />}
			<div className="lane-legend"><Legend /></div>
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
						{(d.outTotalHold ?? 0n) > 0n || (d.inTotalHold ?? 0n) > 0n
							? `${money(d.outTotalHold ?? 0n)} out · ${money(d.inTotalHold ?? 0n)} in`
							: '0'}
					</span>
				</div>
			</div>
			<button type="button" className="btn quiet" style={{ marginTop: 10 }} onClick={() => setDetails(value => !value)}>
				Ledger detail <Icon name={details ? 'chevronDown' : 'chevronRight'} size={13} />
			</button>
			{details && (
				<div className="fade-in" style={{ marginTop: 6 }}>
					<div className="kv">
						<span className="k">Δ</span>
						<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
							{formatMoney(d.delta, meta.decimals, 6)}
						</span>
					</div>
					<div className="kv">
						<span className="k">offdelta</span>
						<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
							{formatMoney(token.delta.offdelta, meta.decimals, 6)}
						</span>
					</div>
					<div className="kv">
						<span className="k">ondelta</span>
						<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
							{formatMoney(token.delta.ondelta, meta.decimals, 6)}
						</span>
					</div>
					<div className="kv">
						<span className="k">Total capacity</span>
						<span className="v num mono" style={{ color: 'var(--ink-2)' }}>
							{formatMoney(d.totalCapacity, meta.decimals, 6)}
						</span>
					</div>
				</div>
			)}
		</section>
	);
}
