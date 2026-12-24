import { CreditUsage } from '../components/rcpan/CreditPolicy';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { UnansweredNotice } from '../components/UnansweredNotice';
import { CopyId } from '../components/CopyId';
import { HOME, PageHead } from '../components/PageHead';
import { Icon } from '../components/Icons';
import { AccountRuler } from '../components/rcpan/AccountRuler';
import { SettlementCard } from '../components/account/SettlementCard';
import { DisputeInProgress } from '../components/account/DisputeInProgress';
import { ManageSheet, type AccountManagePreview, type OpenPart } from '../components/account/ManageSheet';
import { letOwe, manageParts, type ManageTab } from '../components/account/manage-parts';
import { FrameHistory } from '../components/account/FrameHistory';
import { useApp } from '../runtime/store';
import { hasUsdPrice } from '../runtime/financial/prices';
import { accountSafety, formatDuration } from '../runtime/financial/sovereignty';
import { formatUsd } from '../runtime/format';
import { useStartToken } from '../runtime/token-meta';
import { useWallet, type AccountTokenView } from '../runtime/views';
import { Loading } from '../components/Loading';
import { MoneyTerm } from '../components/MoneyTerm';
import { Identicon } from '../components/Identicon';

export function AccountDetail() {
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const visit = useLocation().key;
	const { counterpartyId = '' } = useParams();
	const entityId = useApp(s => s.activeEntityId);
	const wallet = useWallet(entityId);
	const selectedTokenId = useStartToken(wallet);
	const [showFrames, setShowFrames] = useState(false);
	const [part, setPart] = useState<OpenPart>({ id: null });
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
	// A link can name the part of Manage that it means. Another Account starts with every part closed.
	const asked = params.get('close') === '1' ? 'dispute' : params.get('manage');
	const askedToken = params.get('token');
	useEffect(() => {
		const known = manageParts({ label: '' }).find(entry => entry.id === asked);
		setPart({ id: known?.id ?? null, tokenId: askedToken === null ? undefined : Number(askedToken), seek: asked !== null });
	}, [asked, askedToken, counterpartyId, visit]);
	const label = account?.label ?? 'Account';
	const disputePhase = account?.dispute ?? 'none';
	const paymentsFrozen = disputePhase !== 'none';
	const board = wallet.frame?.activeEntity?.core;

	const snapshot = account?.doc.creditorPolicy;
	const policy = snapshot?.entityId === wallet.entityId && snapshot.counterpartyId === account?.counterpartyId ? snapshot : null;
	const [managePreview, setManagePreview] = useState<AccountManagePreview | null>(null);
	const open = (id: ManageTab | null, tokenId?: number): void => setPart({ id, tokenId, seek: true });

	const statusLabel = !account
		? '—'
		: disputePhase === 'closed'
			? 'Closed after dispute'
		: disputePhase === 'active'
			? 'Disputed'
			: disputePhase === 'queued'
				? 'Dispute to sign'
			: disputePhase === 'sent'
				? 'Dispute sent'
			: disputePhase === 'preparing'
				? 'Dispute starting'
				: account.settlement === 'awaiting_you'
					? 'Settlement needs your signature'
					: account.settlement !== 'none'
						? 'Settling'
						: account.frameHeight
							? 'Open'
							: 'Not open yet';

	const status = (
		<span className={paymentsFrozen ? 'badge st-dispute' : statusLabel === 'Open' ? undefined : 'badge'} data-testid="account-status">
			{statusLabel}
		</span>
	);

	return (
		<div className="screen fade-in">
			{account ? <TermChangeNotice accounts={[account]} onClose={() => open('dispute')} /> : null}
			{account ? <UnansweredNotice accounts={[account]} onClose={() => open('dispute')} /> : null}
			<PageHead
				parent={HOME}
				title={
					<>
						<Identicon id={counterpartyId} size="title" />
						{label}
						{account?.isHub ? <span className="chip hub">hub</span> : null}
						{statusLabel === 'Open' ? null : status}
					</>
				}
				sub={
					<>
						{statusLabel === 'Open' ? <>{status} · </> : null}
						<CopyId value={counterpartyId.toLowerCase()} label="Entity ID" />
						{wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''} · {(account?.frameHeight ?? 0).toLocaleString('en-US')} frames signed
					</>
				}
			/>

			<div className="two-col">
			<div>
			<div className="actions pills" style={{ margin: '0 0 18px' }}>
				<button type="button" className="btn primary" disabled={paymentsFrozen} onClick={() => navigate(`/pay?to=${counterpartyId.toLowerCase()}`)}>
					<Icon name="pay" size={18} />
					Pay
				</button>
				<button type="button" className="btn" disabled={!account || paymentsFrozen} onClick={() => open('extend')} data-testid="account-extend-credit">
					<Icon name="plus" size={18} />
					{letOwe(label)}
				</button>
				{account?.isHub ? (
					<button type="button" className="btn" disabled={paymentsFrozen} onClick={() => navigate(`/swap?hub=${counterpartyId.toLowerCase()}`)}>
						<Icon name="swap" size={18} />
						Swap
					</button>
				) : (
					<button type="button" className="btn" disabled={paymentsFrozen} onClick={() => navigate(`/receive`)}>
						<Icon name="receive" size={18} />
						Receive
					</button>
				)}
				<button type="button" className="btn" disabled={!account} onClick={() => open(null)} data-testid="account-manage">
					<Icon name="settings" size={18} />
					Manage
				</button>
				{account && account.dispute === 'none' ? (
					<button type="button" className="btn" onClick={() => open('dispute')} data-testid="account-dispute" title="Take the last balance you both signed to the network. You never need the other side's permission.">
						<Icon name="shield" size={18} />
						Start a dispute
					</button>
				) : null}
			</div>

			{!account && (wallet.loading ? <Loading size="page" rows={5} label="Loading the account…" /> : <p className="note">You have no account here yet.</p>)}
			{disputePhase === 'closed' ? (
				<p role="status" className="note" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Dispute finalized. This account is permanently closed.
				</p>
			) : disputePhase === 'active' ? (
				<DisputeInProgress board={board?.entityId?.toLowerCase() === wallet.entityId ? board.config : undefined} signerId={wallet.signerId} />
			) : disputePhase === 'queued' ? (
				<div className="note st-dispute" style={{ marginBottom: 14, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }} data-testid="account-dispute-state">
					<span role="status">The dispute waits in your J-batch until you sign it. Sending and receiving are paused.</span>
					<button type="button" className="btn sm" onClick={() => navigate('/batch')}>
						Open the J-batch
					</button>
				</div>
			) : disputePhase === 'sent' ? (
				<p role="status" className="note st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					The dispute is sent and waits for the network to confirm it. Sending and receiving are paused.
				</p>
			) : disputePhase === 'preparing' ? (
				<p role="status" className="note st-dispute" style={{ marginBottom: 14 }} data-testid="account-dispute-state">
					Sending and receiving are paused. The dispute joins your J-batch once your open orders are withdrawn.
				</p>
			) : null}
			{account ? <SettlementCard account={account} wallet={wallet} /> : null}
			<div className="tabs account-tabs">
				<button type="button" className={showFrames ? '' : 'active'} aria-pressed={!showFrames} onClick={() => setShowFrames(false)} data-testid="account-tab-balances">
					Balances
				</button>
				<button type="button" className={showFrames ? 'active' : ''} aria-pressed={showFrames} onClick={() => setShowFrames(true)} data-testid="account-tab-frames">
					Signed pages
				</button>
			</div>
			{showFrames ? (
				<FrameHistory entityId={wallet.entityId} counterpartyId={counterpartyId.toLowerCase()} />
			) : (
				account && <AccountRuler key={wallet.entityId + account.counterpartyId} wallet={wallet} account={account}
					active={lanes.active} empty={lanes.empty} preview={managePreview}
					onQuickAction={paymentsFrozen ? undefined : open}
				/>
			)}
			</div>
			<div className="aside">
				{account ? (
					<ManageSheet key={wallet.entityId + account.counterpartyId} account={account} wallet={wallet} part={part} onPart={setPart}
						startTokenId={selectedTokenId} onPreviewChange={setManagePreview} />
				) : null}
				<div className="card">
					<h3 className="caps">What is at stake</h3>
					{policy && account && <CreditUsage policy={policy} account={account} />}
					{!policy && <p className="note" role="alert">Credit limits are not loaded</p>}
					{account ? (
						(() => {
							const safety = accountSafety(account);
							const usd = lanes.active.every(token => hasUsdPrice(token.tokenId)) ? formatUsd : () => '—';
							return (
								<>
									<div className="kv" data-testid="account-exposure">
										<span className="k"><MoneyTerm word="unsecured" other={account} /></span>
										<span className="v num" style={{ color: safety.riskUsd > 0 ? 'var(--risk)' : undefined }}>
											{usd(safety.riskUsd)}
											{safety.riskUsd > 0 && account.isHub && account.dispute === 'none' ? (
												<button type="button" className="btn quiet sm" style={{ marginLeft: 8 }} onClick={() => open('collateral')} data-testid="account-cover" title="Ask the hub to lock its own collateral for what it owes you">
													Cover it
												</button>
											) : null}
										</span>
									</div>
									<div className="kv">
										<span className="k"><MoneyTerm word="collateralized" other={account} /></span>
										<span className="v num" style={{ color: safety.securedUsd > 0 ? 'var(--coll)' : undefined }}>{usd(safety.securedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k">You owe</span>
										<span className="v num" style={{ color: safety.owedUsd > 0 ? 'var(--debt)' : undefined }}>{usd(safety.owedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k">Exit without their help takes</span>
										<span className="v num">{formatDuration(safety.ourResponseSeconds + safety.theirResponseSeconds)}</span>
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
