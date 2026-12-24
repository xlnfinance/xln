import { wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import { CreditPolicy, CreditUsage } from '../components/rcpan/CreditPolicy';
import { OutsideUsdLimit } from '../components/OutsideUsdLimit';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { UnansweredNotice } from '../components/UnansweredNotice';
import { CopyId } from '../components/CopyId';
import { HOME, PageHead } from '../components/PageHead';
import { Icon } from '../components/Icons';
import { AccountRuler } from '../components/rcpan/AccountRuler';
import { SettlementCard } from '../components/account/SettlementCard';
import { DisputeInProgress } from '../components/account/DisputeInProgress';
import { ManageSheet, type AccountManagePreview, type ManageTab } from '../components/account/ManageSheet';
import { FrameHistory } from '../components/account/FrameHistory';
import { useApp } from '../runtime/store';
import { hasDollarRate, hasUsdPrice } from '../runtime/financial/prices';
import { accountSafety, formatDuration } from '../runtime/financial/sovereignty';
import { sendEntityTxs } from '../runtime/tx';
import { amountInputText, formatMoney, formatUsd, parseAmount } from '../runtime/format';
import { useStartToken, catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { useWallet, type AccountTokenView } from '../runtime/views';
import { Loading } from '../components/Loading';
import { Identicon } from '../components/Identicon';

export function AccountDetail() {
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const { counterpartyId = '' } = useParams();
	const entityId = useApp(s => s.activeEntityId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const externalWallet = useApp(s => s.externalWallet);
	const rawCatalog = useApp(s => s.tokenCatalog);
	const wallet = useWallet(entityId);
	const selectedTokenId = useStartToken(wallet);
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
	const disputePhase = account?.dispute ?? 'none';
	const paymentsFrozen = disputePhase !== 'none';
	const board = wallet.frame?.activeEntity?.core;

	const [extending, setExtending] = useState<false | 'limits' | 'token'>(false);
	const snapshot = account?.doc.creditorPolicy;
	const policy = snapshot?.entityId === wallet.entityId && snapshot.counterpartyId === account?.counterpartyId ? snapshot : null;
	const [creditTokenId, setCreditTokenId] = useState<number | null>(null);
	const [manageTokenId, setManageTokenId] = useState<number | undefined>(undefined);
	const [managePreview, setManagePreview] = useState<AccountManagePreview | null>(null);
	const [creditText, setCreditText] = useState('');
	const [submitting, setSubmitting] = useState(false);
	/** The last limit that was sent. It counts only when both sides signed it. */
	const [sentLimit, setSentLimit] = useState<{ counterpartyId: string; tokenId: number; amount: bigint; text: string } | null>(null);
	const waitingLimit = sentLimit && sentLimit.counterpartyId === account?.counterpartyId ? sentLimit : null;
	const signedLimit = waitingLimit ? account?.tokens.find(token => token.tokenId === waitingLimit.tokenId)?.derived.peerCreditLimit : undefined;
	useEffect(() => {
		if (!waitingLimit || signedLimit !== waitingLimit.amount) return;
		setSentLimit(null);
		toast(`Credit limit set to ${waitingLimit.text} for ${label}`);
	}, [waitingLimit, signedLimit, label, toast]);
	const activeCreditTokenId = creditTokenId ?? selectedTokenId;
	const domain = account?.doc.state.domain;
	const meta = getTokenMeta(activeCreditTokenId, catalogForDepository(externalWallet, rawCatalog, domain?.depositoryAddress, domain?.chainId));
	const parsedExtendCredit = useMemo(() => {
		try {
			return creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
		} catch {
			return 0n;
		}
	}, [creditText, meta.decimals]);
	// The own Entity refuses a limit above its own cap. Lowering a limit is always possible.
	const creditLane = policy?.tokens.find(lane => lane.tokenId === activeCreditTokenId);
	const ownCap = creditLane?.hardLimitMinor ?? null;
	const overOwnCap = ownCap !== null && parsedExtendCredit > ownCap && parsedExtendCredit > (creditLane?.peerCreditLimitMinor ?? 0n);
	// The presets are dollars. A token without a committed rate keeps them as its own amount.
	const inDollars = meta.verified === true && hasDollarRate(asTokenId(activeCreditTokenId));
	const presetText = (preset: number): string =>
		inDollars ? amountInputText(wholeUsdToTokenAmount(asTokenId(activeCreditTokenId), BigInt(preset)), meta.decimals) : String(preset);
	const activePreview: AccountManagePreview | null = extending === 'token' && meta.verified === true && creditText.trim()
		? { tokenId: activeCreditTokenId, kind: 'extend-credit', amount: parsedExtendCredit }
		: managePreview;

	const extendCredit = async (): Promise<void> => {
		if (!wallet.entityId || !wallet.signerId || overOwnCap) return;
		setSubmitting(true);
		try {
			if (meta.verified !== true) throw new Error('The network has not confirmed this currency yet. Try again in a moment.');
			if (!creditText.trim()) throw new Error('Enter a credit limit. 0 allows no new credit.');
			const amount = parseAmount(creditText, meta.decimals);
			if (amount < 0n) throw new Error('The limit cannot be negative.');
			await sendEntityTxs(wallet.entityId, wallet.signerId, [
				{ type: 'extendCredit', data: { counterpartyEntityId: counterpartyId.toLowerCase(), tokenId: activeCreditTokenId, amount } },
			]);
			const text = `${formatMoney(amount, meta.decimals)} ${meta.symbol}`;
			setSentLimit({ counterpartyId: counterpartyId.toLowerCase(), tokenId: activeCreditTokenId, amount, text });
			toast(`Limit of ${text} sent. It counts once ${label} signs it.`);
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
			{account ? <TermChangeNotice accounts={[account]} onClose={() => { setExtending(false); setManaging('dispute'); }} /> : null}
			{account ? <UnansweredNotice accounts={[account]} onClose={() => { setExtending(false); setManaging('dispute'); }} /> : null}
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
				<button type="button" className="btn" disabled={paymentsFrozen || !policy}
					onClick={() => { setManaging(false); setExtending('limits'); }} data-testid="account-credit-limit">
					<Icon name="settings" size={18} />
					Credit limit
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
				<button type="button" className="btn" disabled={!account} onClick={() => { setExtending(false); setManageTokenId(selectedTokenId); setManaging(paymentsFrozen ? 'dispute' : 'collateral'); }} data-testid="account-manage">
					<Icon name="settings" size={18} />
					Manage
				</button>
				{account && account.dispute === 'none' ? (
					<button type="button" className="btn" onClick={() => { setExtending(false); setManaging('dispute'); }} data-testid="account-dispute" title="Take the last balance you both signed to the network. You never need the other side's permission.">
						<Icon name="shield" size={18} />
						Dispute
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
					active={lanes.active} empty={lanes.empty} preview={activePreview}
					onQuickAction={!paymentsFrozen ? (action, actionTokenId) => {
						if (action === 'extend-credit') {
							setManaging(false);
							setCreditText('');
							setCreditTokenId(actionTokenId);
							setExtending('token');
							return;
						}
						setExtending(false);
						setManageTokenId(actionTokenId);
						setManaging(action);
					} : undefined}
				/>
			)}
			</div>
			<div className="aside">
				{extending === 'limits' && account && policy && (
					<CreditPolicy policy={policy} account={account} wallet={wallet} close={() => setExtending(false)} />
				)}
				{extending === 'token' && account ? (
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
									<p className="note">The most {label} may owe you. A higher limit lets you receive more; 0 allows no new credit.</p>
								</details>
							</div>
							{meta.verified !== true ? (
								<p className="note issue" role="alert">
									The network has not confirmed this currency yet. Try again in a moment.
								</p>
							) : null}
							<div className="field-row">
								<input className="input big" placeholder="0.00" inputMode="decimal" value={creditText} onChange={event => setCreditText(event.target.value)} autoFocus />
								<span className="muted">{meta.symbol}</span>
							</div>
							{overOwnCap && ownCap !== null ? (
								<p className="note" role="alert" data-testid="credit-over-cap">
									Your own limit for {meta.symbol} in this account is {formatMoney(ownCap, meta.decimals)} {meta.symbol}. Raise it under Credit limit first.
								</p>
							) : null}
							<OutsideUsdLimit entityId={wallet.entityId} hubId={account.counterpartyId} tokenId={activeCreditTokenId} />
						</div>
						<div className="chips" style={{ marginBottom: 10 }}>
							{[1_000, 5_000, 10_000].map(preset => (
								<button key={preset} type="button" onClick={() => setCreditText(presetText(preset))}>
									{inDollars ? '$' : ''}{preset.toLocaleString('en-US')}
								</button>
							))}
						</div>
						<div className="kv" style={{ marginBottom: 10 }}>
							<span className="k">Fee</span>
							<span className="v">$0</span>
						</div>
						<button type="button" className="btn primary" style={{ width: '100%' }} disabled={paymentsFrozen || submitting || !commandReady || meta.verified !== true || !creditText.trim() || overOwnCap} onClick={() => void extendCredit()}>
							{submitting ? 'Sending…' : 'Extend credit'}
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
					{policy && <CreditUsage policy={policy} />}
					{!policy && <p className="note" role="alert">Credit limits are not loaded</p>}
					{account ? (
						(() => {
							const safety = accountSafety(account);
							const usd = lanes.active.every(token => hasUsdPrice(token.tokenId)) ? formatUsd : () => '—';
							return (
								<>
									<div className="kv" data-testid="account-exposure">
										<span className="k">At risk · they owe you</span>
										<span className="v num" style={{ color: safety.riskUsd > 0 ? 'var(--risk)' : undefined }}>
											{usd(safety.riskUsd)}
											{safety.riskUsd > 0 && account.isHub && account.dispute === 'none' ? (
												<button type="button" className="btn quiet sm" style={{ marginLeft: 8 }} onClick={() => { setExtending(false); setManaging('collateral'); }} data-testid="account-cover" title="Ask the hub to lock its own collateral for what it owes you">
													Cover it
												</button>
											) : null}
										</span>
									</div>
									<div className="kv">
										<span className="k">Secured by collateral</span>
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
					{waitingLimit ? (
						<p className="note" role="status" data-testid="credit-limit-waiting">Limit of {waitingLimit.text} sent. Waiting for {label} to sign it.</p>
					) : null}
					<button type="button" className="btn quiet sm" disabled={paymentsFrozen} onClick={() => { setManaging(false); setCreditText(''); setCreditTokenId(selectedTokenId); setExtending('token'); }} data-testid="account-extend-credit">
						<Icon name="plus" size={18} />
						Extend credit
					</button>
				</div>
			</div>
			</div>
		</div>
	);
}
