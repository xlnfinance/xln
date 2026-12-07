import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LENDING_TERM_MS } from '@xln/core/books/lend/state';
import { HOME, PageHead } from '../components/PageHead';
import { LendingPositionSummary } from '../components/LendingPositionSummary';
import { TokenIcon } from '../components/TokenPicker';
import { LendingClose } from '../components/LendingClose';
import { LendingRepay } from '../components/LendingRepay';
import { LendingRiskConsent } from '../components/LendingRiskConsent';
import { BankLendingPolicy } from '../components/BankLendingPolicy';
import { ReceiveCapacity } from '../components/ReceiveCapacity';
import { walletHelp } from '@xln/frontend/lib/utils/ui/walletHelp';
import { useApp } from '../runtime/store';
import { sendEntityTxs, waitFor } from '../runtime/tx';
import { getJson, postJson } from '../runtime/http';
import { fetchLendingState } from '../runtime/financial/lending-http';
import { requestCreditFacility } from '../runtime/credit-officer/request';
import { formatAmount, formatMoney, parseAmount } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { useWallet } from '../runtime/views';
import {
	LENDING_TERMS,
	previewLendingTerms,
	previewSavingsRisk,
	buildLendingBorrowTx,
	buildLendingOfferTx,
	bankOfferFor,
	type LendingState,
	type TermId,
} from '../runtime/financial/lending';

const rate = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

export function Lending() {
	const externalWallet = useApp(s => s.externalWallet);
	const rawCatalog = useApp(s => s.tokenCatalog);
	const entityId = useApp(s => s.activeEntityId);
	const selectedTokenId = useApp(s => s.selectedTokenId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);
	const hubs = useMemo(() => wallet.accounts.filter(account => account.isHub), [wallet.accounts]);
	const [hubId, setHubId] = useState('');
	const [tokenId, setTokenId] = useState<number>(selectedTokenId);
	const [side, setSide] = useState<'lend' | 'borrow'>('lend');
	const [amountText, setAmountText] = useState('');
	const [lendTermId, setLendTermId] = useState<TermId>('demand');
	const [borrowTermId, setBorrowTermId] = useState<TermId>('1d');
	const termId = side === 'lend' ? lendTermId : borrowTermId;
	const setTermId = side === 'lend' ? setLendTermId : setBorrowTermId;
	const [rateText, setRateText] = useState('100');
	const stateKey = `${hubId}:${wallet.entityId}:${tokenId}`;
	const [snapshot, setSnapshot] = useState<{ key: string; state: LendingState | null; error: string } | null>(null);
	// Changing selection hides the old result in this render, before effects or HTTP complete.
	const state = snapshot?.key === stateKey ? snapshot.state : null;
	const stateError = snapshot?.key === stateKey ? snapshot.error : '';
	const [loading, setLoading] = useState(false);
	const refreshVersion = useRef(0);
	const [busy, setBusy] = useState(false);
	const [creditDecision, setCreditDecision] = useState('');
	const [submittedRequest, setSubmittedRequest] = useState<{ id: string; owner: string; hub: string; token: number } | null>(null);
	const requestId = submittedRequest?.owner === wallet.entityId && submittedRequest.hub === hubId && submittedRequest.token === tokenId ? submittedRequest.id : undefined;
	const hub = hubs.find(account => account.counterpartyId === hubId) ?? null;
	const depositoryAddress = hub?.doc.state.domain.depositoryAddress ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.depositoryAddress;
	const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress);
	const meta = getTokenMeta(tokenId, tokenCatalog);
	const tokenMetadataVerified = meta.verified === true;
	const displaySymbol = tokenMetadataVerified ? meta.symbol : `Token #${tokenId}`;
	const formatPoolTotal = (value: bigint) => tokenMetadataVerified ? formatMoney(value, meta.decimals) : `${value.toString()} base units`;
	const bankOffer = hub && state ? bankOfferFor(state.terms, hub.doc.state.domain, tokenId, termId, Date.now()) : { kind: 'none' as const };
	const bankTerms = bankOffer.kind === 'active' ? bankOffer.terms : undefined;
	const quotedRate = side === 'lend' ? (bankTerms ? String(bankTerms.savingsInterestBps) : '') : rateText;
	const bankOfferUnavailable = !bankTerms;
	const borrowPreview = side === 'borrow' && tokenMetadataVerified ? previewLendingTerms(amountText, rateText, meta.decimals, { termMs: LENDING_TERM_MS[termId], lateMs: bankTerms?.loanLateMs ?? 0 }) : null;
	const savingsRisk = side === 'lend' && hub && bankTerms && tokenMetadataVerified ? previewSavingsRisk(hub, tokenId, amountText, quotedRate, meta.decimals) : null;
	const needsRiskConsent = savingsRisk?.ok === true && savingsRisk.requiredLimit > savingsRisk.currentLimit;
	const quoteError = borrowPreview?.ok === false || savingsRisk?.ok === false;
	const needsReceiveCapacity = borrowPreview?.ok === true && borrowPreview.principal > (hub?.tokens.find(token => token.tokenId === tokenId)?.derived.inCapacity ?? 0n);

	useEffect(() => {
		const firstHub = hubs[0];
		if (!hubId && firstHub) setHubId(firstHub.counterpartyId);
	}, [hubs, hubId]);

	const refresh = useCallback(async (silent = false) => {
		if (!hubId || !wallet.entityId) return;
		const version = ++refreshVersion.current;
		if (!silent) setLoading(true);
		try {
			const next = await fetchLendingState({ hubEntityId: hubId, userEntityId: wallet.entityId, tokenId, ...(requestId ? { requestId } : {}) });
			if (version !== refreshVersion.current) return;
			setSnapshot({ key: stateKey, state: next, error: '' });
		} catch (error) {
			if (version !== refreshVersion.current) return;
			setSnapshot({ key: stateKey, state: null, error: error instanceof Error ? error.message : String(error) });
		} finally {
			if (!silent && version === refreshVersion.current) setLoading(false);
		}
	}, [hubId, wallet.entityId, tokenId, requestId, stateKey]);

	useEffect(() => {
		let stopped = false;
		let timer = 0;
		let first = true;
		// The bank can commit after our last Account ACK. Its HTTP view must
		// refresh independently of local heights and routing-profile gossip.
		const schedule = (): void => {
			window.clearTimeout(timer);
			if (stopped || document.visibilityState === 'hidden') return;
			timer = window.setTimeout(() => void poll(), 2_000);
		};
		const poll = async (): Promise<void> => {
			const silent = !first;
			first = false;
			await refresh(silent);
			schedule();
		};
		const onVisibility = (): void => {
			if (document.visibilityState === 'visible') void poll();
			else window.clearTimeout(timer);
		};
		document.addEventListener('visibilitychange', onVisibility);
		void poll();
		return () => {
			stopped = true;
			window.clearTimeout(timer);
			document.removeEventListener('visibilitychange', onVisibility);
			refreshVersion.current++;
		};
	}, [refresh]);

	const submit = async (): Promise<void> => {
		if (!tokenMetadataVerified) {
			toast('Token metadata unavailable from Depository', 'danger');
			return;
		}
		if (!bankTerms || bankOfferUnavailable || needsRiskConsent || needsReceiveCapacity || quoteError) return;
		if (!wallet.signerId || !hubId) return;
		setBusy(true);
		try {
			const amount = parseAmount(amountText, meta.decimals);
			if (amount <= 0n) throw new Error('Enter a positive amount');
			const bps = Math.max(0, Math.floor(Number(quotedRate) || 0));
			const tx =
				side === 'lend'
					? buildLendingOfferTx({ hubEntityId: hubId, tokenId, amount, termId, interestBps: bps })
					: buildLendingBorrowTx({ hubEntityId: hubId, tokenId, amount, termId, maxInterestBps: bps, maxLateMs: bankTerms.loanLateMs });
			let latestCommittedState = state;
			if (tx.type === 'lendingBorrow') {
				setCreditDecision('Checking borrowing facility…');
				const approved = state?.facilities.some(facility => facility.borrowerEntityId === wallet.entityId
					&& facility.tokenId === tokenId && facility.termId === termId && facility.maxPrincipal >= amount
					&& facility.expiresAt > Date.now() && facility.jNonce === hub?.doc.state.jNonce);
				if (!approved && termId !== 'demand') {
					const submitted = await requestCreditFacility({ hubEntityId: hubId, borrowerEntityId: wallet.entityId,
						tokenId, amount, termId }, setCreditDecision, { getJson, postJson });
					if (submitted) await waitFor(async () => {
						const committed = await fetchLendingState({ hubEntityId: hubId, userEntityId: wallet.entityId, tokenId });
						latestCommittedState = committed;
						return committed.facilities.some(facility => facility.borrowerEntityId === wallet.entityId
							&& facility.tokenId === tokenId && facility.termId === termId && facility.maxPrincipal >= amount
							&& facility.expiresAt > Date.now() && facility.jNonce === hub?.doc.state.jNonce);
					}, 'bank facility commitment', 25_000, 250);
					else {
						latestCommittedState = await fetchLendingState({ hubEntityId: hubId, userEntityId: wallet.entityId, tokenId });
					}
				}
				setCreditDecision(approved ? 'Using committed bank approval.' : 'Facility check complete. Submitting the ordinary loan request.');
			}
			const liveState = useApp.getState();
			const liveMeta = getTokenMeta(tokenId, catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress));
			if (liveMeta.verified !== true || liveMeta.decimals !== meta.decimals) {
				throw new Error('Token metadata unavailable from Depository');
			}
			if (tx.type === 'lendingBorrow' && hub && latestCommittedState) {
				const liveOffer = bankOfferFor(latestCommittedState.terms, hub.doc.state.domain, tokenId, termId, Date.now());
				if (liveOffer.kind !== 'active' || liveOffer.terms.loanLateMs !== bankTerms.loanLateMs) {
					throw new Error('Bank lending terms changed before submission');
				}
			}
			await sendEntityTxs(wallet.entityId, wallet.signerId, [tx]);
			if (tx.type === 'lendingBorrow') setSubmittedRequest({ id: tx.data.requestId, owner: wallet.entityId, hub: hubId, token: tokenId });
			toast(side === 'lend' ? `Offered ${formatMoney(amount, meta.decimals)} ${meta.symbol} to ${hub?.label ?? 'the hub'}` : `Borrow request for ${formatMoney(amount, meta.decimals)} ${meta.symbol} sent`);
			setAmountText('');
			if (tx.type !== 'lendingBorrow') void refresh();
		} catch (error) {
			setCreditDecision(error instanceof Error ? error.message : String(error));
			toast(error instanceof Error ? error.message : String(error), 'danger');
		} finally {
			setBusy(false);
		}
	};

	const myLoans = state?.loans.filter(loan => loan.borrowerEntityId.toLowerCase() === wallet.entityId) ?? [];
	const myPools = state?.savings.filter(pool => pool.lenderEntityId.toLowerCase() === wallet.entityId) ?? [];

	return (
		<div className="screen fade-in">
			<PageHead
				title="Lending"
				parent={HOME}
				actions={
					<details className="ux-help">
						<summary>?</summary>
						<p className="note">{walletHelp.lendingBalance}</p>
					</details>
				}
			/>
			{wallet.frame?.activeEntity?.core.profile?.isHub === true && <BankLendingPolicy wallet={wallet} />}
			<div className="two-col">
				<div>
					{hubs.length === 0 ? (
						<p className="note">Lending runs through a hub. Open an account with one first.</p>
					) : (
						<>
							<div className="field">
								<span className="field-label">Hub</span>
								<div className="mode-grid">
									{hubs.map(account => (
										<button key={account.counterpartyId} type="button" className={`mode-card${hubId === account.counterpartyId ? ' active' : ''}`} onClick={() => setHubId(account.counterpartyId)}>
											<span className="t">{account.label}</span>
											<span className="s">{account.tokens.length} lanes</span>
										</button>
									))}
								</div>
							</div>
							<div className="field">
								<span className="field-label">Token</span>
								<div className="mode-grid compact">
									{(hub?.tokens ?? []).map(token => {
										const tokenMeta = getTokenMeta(token.tokenId, tokenCatalog);
										return (
										<button key={token.tokenId} type="button" className={`mode-card${tokenId === token.tokenId ? ' active' : ''}`} onClick={() => setTokenId(token.tokenId)}>
											<span className="t">{tokenMeta.verified ? tokenMeta.symbol : `Token #${token.tokenId}`}</span>
											<span className="s">{tokenMeta.verified ? tokenMeta.name : 'Metadata unavailable'}</span>
										</button>
										);
									})}
								</div>
							</div>
							<div className="segc" style={{ marginBottom: 14 }} role="tablist">
								<button type="button" role="tab" aria-selected={side === 'lend'} className={side === 'lend' ? 'active' : ''} onClick={() => { setSide('lend'); setRateText('100'); }} data-testid="lend-side-lend">
									Lend
								</button>
								<button type="button" role="tab" aria-selected={side === 'borrow'} className={side === 'borrow' ? 'active' : ''} onClick={() => { setSide('borrow'); setRateText('250'); }} data-testid="lend-side-borrow">
									Borrow
								</button>
							</div>
							<div className="field">
								<div className="field-head">
									<span className="field-label">{side === 'lend' ? 'Amount to lend' : 'Amount to borrow'}</span>
									{side === 'lend' && hub && tokenMetadataVerified ? (() => {
										const lendSpendable = hub.tokens.find(token => token.tokenId === tokenId)?.derived.outCapacity ?? 0n;
										return lendSpendable > 0n ? (
											<button
												type="button"
												className="btn quiet num"
												style={{ fontSize: 12 }}
												onClick={() => setAmountText(formatAmount(lendSpendable, meta.decimals, meta.decimals))}
												data-testid="lend-max"
											>
												Max {formatMoney(lendSpendable, meta.decimals)} {meta.symbol}
											</button>
										) : null;
									})() : null}
								</div>
								<div className="field-row">
									<input className="input big" placeholder="0.00" inputMode="decimal" value={amountText} onChange={event => setAmountText(event.target.value)} data-testid="lend-amount" />
									<span className="muted">{displaySymbol}</span>
								</div>
							</div>
							<div className="field">
								<span className="field-label">Term</span>
								<div className="mode-grid compact">
									{LENDING_TERMS.filter(entry => side === 'lend' || entry.id !== 'demand').map(entry => (
										<button key={entry.id} type="button" className={`mode-card${termId === entry.id ? ' active' : ''}`} onClick={() => setTermId(entry.id)}>
											<span className="t">{entry.label}</span>
										</button>
									))}
								</div>
							</div>
							<div className="field">
								<div className="field-head">
									<span className="field-label">{side === 'lend' ? 'Rate' : 'Max rate'}</span>
									<span className="rate-hero num">
										{quotedRate ? `${rate(Number(quotedRate))} ${termId === 'demand' ? '/ yr' : '/ term'}` : bankOffer.kind === 'not-lending' ? 'Not offered' : 'No offer'}
									</span>
								</div>
								<div className="field-row">
									<input className="input" inputMode="numeric" readOnly={side === 'lend'} value={quotedRate} onChange={event => setRateText(event.target.value)} data-testid="lend-rate" />
									<span className="chip">{quotedRate ? `${rate(Number(quotedRate))}` : '—'}</span>
									<span className="muted" style={{ fontSize: 12 }}>bps {termId === 'demand' ? '· simple / yr' : '· per term'}</span>
								</div>
								{side === 'borrow' ? (
									<div className="chips" style={{ marginTop: 6 }}>
										{[{ label: '1%', bps: '100' }, { label: '2%', bps: '200' }, { label: '5%', bps: '500' }].map(preset => (
											<button key={preset.bps} type="button" className={quotedRate === preset.bps ? 'active' : ''} onClick={() => setRateText(preset.bps)}>
												{preset.label} max
											</button>
										))}
									</div>
								) : null}
							</div>
							{bankOfferUnavailable && <p className="note" data-testid="lending-bank-terms">{bankOffer.kind === 'not-lending'
								? side === 'lend' ? `This bank does not take ${displaySymbol} savings for this term.` : `This bank does not lend ${displaySymbol} for this term.`
								: 'This bank has not published an offer for this asset and term yet.'}</p>}
							{side === 'borrow' && state && !state.facilities.some(facility => facility.borrowerEntityId.toLowerCase() === wallet.entityId && facility.tokenId === tokenId && facility.termId === termId && facility.maxPrincipal > 0n && facility.expiresAt > Date.now()) && <p className="note" data-testid="lending-no-facility">No approved facility for this borrower, token and term.</p>}
							{side === 'borrow' && <p className="note" data-testid="lending-bank-approval">{bankTerms ? `Bank loan rate: ${rate(bankTerms.loanInterestBps)} per term. ` : ''}The bank must approve your facility before it can fund a request.</p>}
							{borrowPreview && <p className="note" data-testid="lending-borrow-preview">
								{!borrowPreview.ok ? borrowPreview.error : <>
									Term repayment: {formatAmount(borrowPreview.repayment, meta.decimals, meta.decimals)} {meta.symbol}, due {termId === '1m' ? '30 days' : (LENDING_TERMS.find(entry => entry.id === termId)?.label ?? termId)} after approval.
									{' '}Early repayment charges only elapsed interest. After maturity, simple interest continues for at most {(bankTerms?.loanLateMs ?? 0) / 3_600_000} hours. Maximum repayment: {formatAmount(borrowPreview.maximum, meta.decimals, meta.decimals)} {meta.symbol}. No compounding. These bounds use your maximum rate; the confirmed rate may be lower.
								</>}
							</p>}
							{savingsRisk?.ok === false && <p role="alert">{savingsRisk.error}</p>}
							{hub && borrowPreview?.ok && <ReceiveCapacity
								account={hub.doc.state} ownerEntityId={wallet.entityId} signerId={wallet.signerId}
								counterpartyEntityId={hubId} accountLabel={hub.label} jurisdiction={wallet.jurisdiction}
								tokenId={tokenId} requiredAmount={borrowPreview.principal} disabled={busy || hub.disputed}
							/>}
							{needsRiskConsent && savingsRisk?.ok && <LendingRiskConsent
								entityId={wallet.entityId} signerId={wallet.signerId} hubId={hubId} tokenId={tokenId}
								depositoryAddress={hub?.doc.state.domain.depositoryAddress}
								currentLimit={savingsRisk.currentLimit} requiredLimit={savingsRisk.requiredLimit}
								disabled={busy || !wallet.signerId || Boolean(hub?.disputed)}
							/>}
							{!tokenMetadataVerified && <p className="note" role="alert">Token metadata unavailable from Depository for token #{tokenId}.</p>}
							<button type="button" className="btn primary" disabled={!tokenMetadataVerified || bankOfferUnavailable || busy || !commandReady || !amountText.trim() || !hubId || quoteError || needsRiskConsent || needsReceiveCapacity} onClick={() => void submit()} data-testid="lend-submit">
								{busy ? 'Sending…' : side === 'lend' ? 'Save with this bank' : 'Request the loan'}
							</button>
							{creditDecision && <p role="status" data-testid="credit-officer-decision">{creditDecision}</p>}
							{requestId && <p role="status" data-testid="lending-request-status">
								{!state || state.requestId !== requestId || state.requestStatus === null || state.requestStatus === 'unseen' ? 'Waiting for the bank to process your request.'
									: state.requestStatus === 'not-funded' ? 'Request processed. No loan was funded. The bank needs an approved facility and available funds.'
										: state.requestStatus === 'opening' ? 'Bank funding is awaiting Account confirmation.'
											: `Loan ${state.requestStatus}. See your loan below for the committed balance and terms.`}
							</p>}
							<div className="field-head" style={{ marginTop: 10 }}>
								<span className="note" style={{ margin: 0 }}>
									{side === 'lend'
										? termId === 'demand' ? 'Withdraw any time · simple interest up to 1 yr' : 'Principal + fixed return at maturity'
										: 'Requires hub facility · simple interest on elapsed time'}
								</span>
								<details className="ux-help">
									<summary>?</summary>
									<p className="note">
										{side === 'lend'
											? termId === 'demand'
												? 'Withdraw at any time with interest earned until payment. Each signed rate covers up to 1 year; renewal needs both sides online.'
												: 'Early cancellation returns principal without term interest; payout requires inbound Account capacity.'
											: 'Draws transfer principal once without changing your credit limit; early repayment pays elapsed interest.'}
									</p>
								</details>
							</div>
						</>
					)}
				</div>
				<div className="aside">
					<div className="card" data-testid="lending-state" data-ready={state !== null ? 'yes' : 'no'}>
						<div className="sect" style={{ marginTop: 0 }}>
							<h3 className="caps">{hub ? `${hub.label} pool` : 'Pool'}</h3>
							<button type="button" className="more" onClick={() => void refresh()} disabled={loading}>
								{loading ? 'Loading…' : 'Refresh'}
							</button>
						</div>
						{stateError ? (
							<p className="note" style={{ color: 'var(--debt)' }}>
								{stateError.includes('HTTP API') ? 'Connect to a hosted hub to load live lending pools.' : stateError}
							</p>
						) : null}
						{state ? (
							<>
								<div className="kv">
									<span className="k">Savings principal</span>
									<span className="v num">{formatPoolTotal(state.totals.savingsPrincipal)}</span>
								</div>
								<div className="kv">
									<span className="k">Outstanding loan principal</span>
									<span className="v num">{formatPoolTotal(state.totals.loanPrincipal)}</span>
								</div>
								<div className="kv">
									<span className="k">Active principal</span>
									<span className="v num">{formatPoolTotal(state.totals.activePrincipal)}</span>
								</div>
							</>
						) : stateError ? null : (
							<p className="note">
								{loading ? 'Reading the pool…' : 'This hub has published no pool yet, so there is nothing to lend into or borrow from.'}
							</p>
						)}
					</div>
					{myPools.length > 0 ? (
						<div className="card">
							<h3 className="caps">Your offers</h3>
							{myPools.map((pool, index) => (
								<div key={pool.positionId}>
								<div className={`row${index === 0 ? ' first' : ''}`}>
									<span className="rt">
										<TokenIcon tokenId={pool.tokenId} />
										<LendingPositionSummary row={pool} catalog={tokenCatalog} />
									</span>
								</div>
								{pool.rateExpiresAt !== null && <p className="note" data-testid="savings-rate-coverage">{pool.rateExpiresAt <= Date.now() ? 'Rate coverage ended. Your principal and earned interest remain owed; further interest needs a signed renewal.' : `Signed rate coverage ends ${new Date(pool.rateExpiresAt).toLocaleString()}. Renewal cannot exceed your accepted risk.`}</p>}
								<LendingClose pool={pool} wallet={wallet} onSubmitted={() => void refresh()} />
								</div>
							))}
						</div>
					) : null}
					{myLoans.length > 0 ? (
						<div className="card">
							<h3 className="caps">Your loans</h3>
							{myLoans.map((loan, index) => (
								<div key={loan.loanId} className={`row${index === 0 ? ' first' : ''}`}>
									<span className="rt">
										<TokenIcon tokenId={loan.tokenId} />
										<LendingPositionSummary row={loan} catalog={tokenCatalog} />
									</span>
									<LendingRepay loan={loan} wallet={wallet} onSubmitted={() => void refresh()} />
								</div>
							))}
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
}
