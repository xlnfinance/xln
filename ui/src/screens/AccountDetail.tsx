import { useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { CopyId } from '../components/CopyId';
import { HOME, PageHead } from '../components/PageHead';
import { Icon } from '../components/Icons';
import { TokenSection } from '../components/account/TokenSection';
import { SettlementCard } from '../components/account/SettlementCard';
import { ManageSheet, type AccountManagePreview, type ManageTab } from '../components/account/ManageSheet';
import { FrameHistory } from '../components/account/FrameHistory';
import { useApp } from '../runtime/store';
import { accountSafety, formatDuration } from '../runtime/financial/sovereignty';
import { usdOf } from '../runtime/financial/prices';
import { disputeView } from '../runtime/financial/manage';
import { sendEntityTxs } from '../runtime/tx';
import { formatMoney, formatUsd, parseAmount } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { useWallet, type AccountTokenView } from '../runtime/views';

export function AccountDetail() {
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const { counterpartyId = '' } = useParams();
	const entityId = useApp(s => s.activeEntityId);
	const selectedTokenId = useApp(s => s.selectedTokenId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);
	const [showEmpty, setShowEmpty] = useState(false);
	const [showFrames, setShowFrames] = useState(false);
	const [managing, setManaging] = useState<false | ManageTab>(params.get('close') === '1' ? 'dispute' : false);
	const account = wallet.accounts.find(entry => entry.counterpartyId === counterpartyId.toLowerCase()) ?? null;
	// A lane with no position, no credit either way and no collateral is plumbing until money touches it.
	const lanes = useMemo(() => {
		const tokens = account?.tokens ?? [];
		const isEmpty = (token: AccountTokenView): boolean =>
			token.signed === 0n &&
			token.derived.ownCreditLimit === 0n &&
			token.derived.peerCreditLimit === 0n &&
			token.derived.collateral === 0n &&
			(token.derived.outTotalHold ?? 0n) === 0n &&
			(token.derived.inTotalHold ?? 0n) === 0n;
		return { active: tokens.filter(token => !isEmpty(token)), empty: tokens.filter(isEmpty) };
	}, [account]);
	const label = account?.label ?? 'Account';
	const dispute = account ? disputeView(account.doc, account.isLeft, wallet.frame?.activeEntity?.core?.jBatchState?.batch ?? null) : null;

	const [extending, setExtending] = useState(false);
	const [creditTokenId, setCreditTokenId] = useState<number | null>(null);
	const [manageTokenId, setManageTokenId] = useState<number | undefined>(undefined);
	const [managePreview, setManagePreview] = useState<AccountManagePreview | null>(null);
	const [creditText, setCreditText] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const activeCreditTokenId = creditTokenId ?? selectedTokenId;
	const meta = getTokenMeta(activeCreditTokenId);
	const parsedExtendCredit = useMemo(() => {
		try {
			return creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
		} catch {
			return 0n;
		}
	}, [creditText, meta.decimals]);
	const activePreview: AccountManagePreview | null = extending && meta.verified === true && creditText.trim()
		? { tokenId: activeCreditTokenId, kind: 'extend-credit', amount: parsedExtendCredit }
		: managePreview;

	const extendCredit = async (): Promise<void> => {
		if (!wallet.entityId || !wallet.signerId) return;
		setSubmitting(true);
		try {
			if (meta.verified !== true) throw new Error('Token metadata unavailable from Depository');
			if (!creditText.trim()) throw new Error('Enter a credit limit (0 revokes future credit)');
			const amount = parseAmount(creditText, meta.decimals);
			if (amount < 0n) throw new Error('Enter a non-negative amount');
			await sendEntityTxs(wallet.entityId, wallet.signerId, [
				{ type: 'extendCredit', data: { counterpartyEntityId: counterpartyId.toLowerCase(), tokenId: activeCreditTokenId, amount } },
			]);
			toast(`Credit limit set to ${formatMoney(amount, meta.decimals)} ${meta.symbol} for ${label}`);
			setExtending(false);
			setCreditText('');
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
		} finally {
			setSubmitting(false);
		}
	};

	const statusLabel = !account
		? '—'
		: dispute?.phase === 'closed'
			? 'Closed after dispute'
		: dispute?.phase === 'active'
			? 'Disputed'
			: dispute?.phase === 'queued'
				? 'Dispute queued'
			: dispute?.phase === 'sent'
				? 'Dispute sent'
			: dispute?.phase === 'preparing'
				? 'Dispute preparing'
				: account.settlement === 'awaiting_you'
					? 'Settlement needs your signature'
					: account.settlement !== 'none'
						? 'Settling'
						: 'Open';

	const statusTone =
		dispute && dispute.phase !== 'none' ? 'st-dispute' : account?.settlement === 'awaiting_you' ? 'st-pending' : 'st-settled';

	return (
		<div className="screen fade-in">
			{account ? <TermChangeNotice accounts={[account]} onClose={() => { setExtending(false); setManaging('dispute'); }} /> : null}
			<PageHead
				parent={HOME}
				title={
					<>
						<span className="avatar">{label.slice(0, 1).toUpperCase()}</span>
						{label}
						{account?.isHub ? <span className="chip hub">hub</span> : null}
						<span className={`status-pill ${statusTone}`} data-testid="account-status">
							{statusLabel}
						</span>
					</>
				}
				sub={
					<>
						<CopyId value={counterpartyId.toLowerCase()} label="Entity ID" />
						{wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''} · {(account?.frameHeight ?? 0).toLocaleString('en-US')} frames signed
					</>
				}
			/>

			<div className="two-col">
			<div>
			<div className="actions pills" style={{ margin: '0 0 18px' }}>
				<button type="button" className="btn primary" disabled={account?.disputed} onClick={() => navigate(`/pay?to=${counterpartyId.toLowerCase()}`)}>
					<Icon name="pay" size={18} />
					Pay
				</button>
				<button type="button" className="btn" disabled={account?.disputed} onClick={() => { setManaging(false); setCreditTokenId(selectedTokenId); setExtending(true); }} data-testid="account-extend-credit">
					<Icon name="plus" size={18} />
					Extend credit
				</button>
				{account?.isHub ? (
					<button type="button" className="btn" disabled={account.disputed} onClick={() => navigate(`/swap?hub=${counterpartyId.toLowerCase()}`)}>
						<Icon name="swap" size={18} />
						Swap
					</button>
				) : (
					<button type="button" className="btn" disabled={account?.disputed} onClick={() => navigate(`/receive`)}>
						<Icon name="receive" size={18} />
						Receive
					</button>
				)}
				<button type="button" className="btn" disabled={!account} onClick={() => { setExtending(false); setManageTokenId(selectedTokenId); setManaging(account?.disputed ? 'dispute' : 'collateral'); }} data-testid="account-manage">
					<Icon name="settings" size={18} />
					Manage
				</button>
				{account && account.dispute === 'none' ? (
					<button type="button" className="btn" onClick={() => { setExtending(false); setManaging('dispute'); }} data-testid="account-dispute" title="Take the last page you both signed to the chain. You never need the other side's permission.">
						<Icon name="shield" size={18} />
						Dispute
					</button>
				) : null}
			</div>

			{!account && !wallet.loading && <p className="note">No account with this counterparty yet.</p>}
			{dispute?.phase === 'closed' ? (
				<p role="status" className="state" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Dispute finalized. This account is permanently closed.
				</p>
			) : dispute?.phase === 'active' ? (
				<p role="status" className="state st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Dispute in progress{dispute.observedOnChain ? ' on-chain' : ''}. Sending and receiving are paused.
				</p>
			) : dispute?.phase === 'queued' ? (
				<div className="state st-dispute" style={{ marginBottom: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }} data-testid="account-dispute-state">
					<span role="status">Dispute start queued in your on-chain batch. Sending and receiving are paused.</span>
					<button type="button" className="btn sm" onClick={() => navigate('/manage')}>
						Review &amp; sign batch →
					</button>
				</div>
			) : dispute?.phase === 'sent' ? (
				<p role="status" className="state st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Dispute start sent to the chain. Waiting for on-chain dispute confirmation; the account stays frozen.
				</p>
			) : dispute?.phase === 'preparing' ? (
				<p role="status" className="state st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Dispute preparing. Traffic is frozen; the on-chain start joins your batch once orders are withdrawn.
				</p>
			) : null}
			{account ? <SettlementCard account={account} wallet={wallet} /> : null}
			<div className="tabs account-tabs">
				<button type="button" className={showFrames ? '' : 'active'} aria-pressed={!showFrames} onClick={() => setShowFrames(false)} data-testid="account-tab-balances">
					Balances
				</button>
				<button type="button" className={showFrames ? 'active' : ''} aria-pressed={showFrames} onClick={() => setShowFrames(true)} data-testid="account-tab-frames">
					Signed frames
				</button>
			</div>
			{showFrames ? (
				<FrameHistory entityId={wallet.entityId} counterpartyId={counterpartyId.toLowerCase()} />
			) : (
				<>
					{lanes.active.map(token => (
						<TokenSection
							key={token.tokenId}
							token={token}
							disputed={account?.disputed ?? false}
							preview={activePreview?.tokenId === token.tokenId ? activePreview : null}
							onQuickAction={!account?.disputed ? (action, actionTokenId) => {
								if (action === 'extend-credit') {
									setManaging(false);
									setCreditTokenId(actionTokenId);
									setExtending(true);
									return;
								}
								setExtending(false);
								setManageTokenId(actionTokenId);
								setManaging(action);
							} : undefined}
						/>
					))}
					{lanes.empty.length > 0 ? (
						<div className="account-links">
							<button type="button" className="btn quiet" onClick={() => setShowEmpty(value => !value)} data-testid="account-unused-lanes" data-open={showEmpty ? 'yes' : 'no'}>
								{showEmpty ? 'Hide' : 'Show'} {lanes.empty.length} unused {lanes.empty.length === 1 ? 'token' : 'tokens'} ·{' '}
								{lanes.empty.map(token => getTokenMeta(token.tokenId).symbol).join(', ')}
							</button>
						</div>
					) : null}
					{showEmpty ? lanes.empty.map(token => (
						<TokenSection
							key={token.tokenId}
							token={token}
							disputed={account?.disputed ?? false}
							preview={activePreview?.tokenId === token.tokenId ? activePreview : null}
							onQuickAction={!account?.disputed ? (action, actionTokenId) => {
								if (action === 'extend-credit') {
									setManaging(false);
									setCreditTokenId(actionTokenId);
									setExtending(true);
									return;
								}
								setExtending(false);
								setManageTokenId(actionTokenId);
								setManaging(action);
							} : undefined}
						/>
					)) : null}
				</>
			)}
			</div>
			<div className="aside">
				{extending && account ? (
					<section role="dialog" aria-label="Extend credit" className="card inspector-card fade-in" data-testid="extend-credit-inspector">
						<div className="inspector-head">
							<h3 className="caps" style={{ margin: 0 }}>Extend credit</h3>
							<button type="button" className="icon-btn" aria-label="Close" onClick={() => setExtending(false)} data-testid="sheet-close">
								<Icon name="close" size={15} />
							</button>
						</div>
						<div className="field">
							<div className="field-head">
								<span className="field-label">Credit line · {meta.symbol}</span>
								<details className="ux-help">
									<summary>?</summary>
									<p className="note">Caps how much {label} can owe you (0 revokes future credit). Widens what you can receive and route.</p>
								</details>
							</div>
							{meta.verified !== true ? (
								<p className="note" role="alert" style={{ color: 'var(--debt)' }}>
									Token metadata unavailable from active Depository. Reload assets before signing.
								</p>
							) : null}
							<div className="field-row">
								<input className="input big" placeholder="0.00" inputMode="decimal" value={creditText} onChange={event => setCreditText(event.target.value)} autoFocus />
								<span className="muted">{meta.symbol}</span>
							</div>
						</div>
						<div className="chips" style={{ marginBottom: 10 }}>
							{['1000', '5000', '10000'].map(preset => (
								<button key={preset} type="button" onClick={() => setCreditText(preset)}>
									{Number(preset).toLocaleString('en-US')}
								</button>
							))}
						</div>
						<div className="kv" style={{ marginBottom: 10 }}>
							<span className="k">Settlement</span>
							<span className="v st-settled">Instant · $0 fee</span>
						</div>
						<button type="button" className="btn primary" style={{ width: '100%' }} disabled={account.disputed || submitting || !commandReady || meta.verified !== true || !creditText.trim()} onClick={() => void extendCredit()}>
							{submitting ? 'Extending…' : 'Extend credit'}
						</button>
					</section>
				) : null}
				{managing && account ? (
					<ManageSheet
						account={account}
						wallet={wallet}
						initialTab={managing}
						initialTokenId={manageTokenId}
						onPreviewChange={setManagePreview}
						onClose={() => setManaging(false)}
					/>
				) : null}
				<div className="card">
					<h3 className="caps">What is at stake</h3>
					{account ? (
						(() => {
							const safety = accountSafety(account);
							return (
								<>
									<div className="kv" data-testid="account-exposure">
										<span className="k">At risk · they owe you</span>
										<span className="v num" style={{ color: safety.riskUsd > 0 ? 'var(--risk)' : undefined }}>
											{formatUsd(safety.riskUsd)}
											{safety.riskUsd > 0 && account.isHub && account.dispute === 'none' ? (
												<button type="button" className="btn quiet sm" style={{ marginLeft: 8 }} onClick={() => { setExtending(false); setManaging('collateral'); }} data-testid="account-cover" title="Ask the hub to lock its own collateral for what it owes you">
													Cover it
												</button>
											) : null}
										</span>
									</div>
									<div className="kv">
										<span className="k">Their debt covered by collateral</span>
										<span className="v num" style={{ color: safety.securedUsd > 0 ? 'var(--coll)' : undefined }}>{formatUsd(safety.securedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k">Collateral you posted</span>
										<span className="v num">{formatUsd(account.tokens.reduce((sum, token) => sum + usdOf(token.tokenId, token.derived.outCollateral), 0))}</span>
									</div>
									<div className="kv">
										<span className="k">You owe</span>
										<span className="v num" style={{ color: safety.owedUsd > 0 ? 'var(--debt)' : undefined }}>{formatUsd(safety.owedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k">Answer window</span>
										<span className="v num">{formatDuration(safety.theirResponseSeconds)}</span>
									</div>
								</>
							);
						})()
					) : null}
				</div>
			</div>
			</div>
		</div>
	);
}
