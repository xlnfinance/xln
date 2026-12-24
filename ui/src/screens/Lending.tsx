import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LENDING_TERM_MS } from '@xln/core/books/lend/state';
import { HOME, PageHead } from '../components/PageHead';
import { BankAnswers } from '../components/BankAnswer';
import { BankRequests } from '../components/BankRequests';
import { LendingPositionSummary } from '../components/LendingPositionSummary';
import { TokenIcon } from '../components/TokenPicker';
import { LendingClose } from '../components/LendingClose';
import { LendingRepay } from '../components/LendingRepay';
import { LendingRiskConsent } from '../components/LendingRiskConsent';
import { LoanReceipt, LoanReview } from '../components/LoanSheet';
import { BankLendingPolicy } from '../components/BankLendingPolicy';
import { ErrorText } from '../components/ErrorText';
import { ReceiveCapacity } from '../components/ReceiveCapacity';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';
import { walletHelp } from '@xln/frontend/lib/utils/ui/walletHelp';
import { getAdapter } from '../runtime/adapter';
import { requestCreditFacility } from '../runtime/credit-officer/request';
import { getJson, postJson, resolveApiBase } from '../runtime/http';
import { useApp } from '../runtime/store';
import { signedLendingPositions } from '../runtime/financial/lending-balance';
import { fetchLendingState } from '../runtime/financial/lending-http';
import { hasBorrowingFacility, submitLendingOrder, type LendingSubmitDeps } from '../runtime/financial/lending-submit';
import { readAccountState } from '../runtime/financial/swap';
import { amountInputText, formatMoney } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs, waitFor } from '../runtime/tx';
import { useWallet } from '../runtime/views';
import {
	LENDING_TERMS,
	loanInterestCover,
	ownMoney,
	previewLendingTerms,
	previewSavingsRisk,
	bankOfferFor,
	percentOf,
	type LendingState,
	type TermId,
} from '../runtime/financial/lending';

const RATE_INPUT = /^(100|\d{0,2}(\.\d{0,2})?)$/;

const requestText = (state: LendingState | null, requestId: string, expiresAt: number, bankAnswers: boolean): string => {
	if (!state || state.requestId !== requestId || state.requestStatus === null || state.requestStatus === 'unseen') {
		if (!bankAnswers) return 'The bank does not answer right now, so the result of your request is not known yet. Do not send it again.';
		return Date.now() < expiresAt ? 'Waiting for the bank to process your request.'
			: 'The bank did not see your request in time, so it has expired. You owe nothing. You can ask again.';
	}
	if (state.requestStatus === 'not-funded') return 'No loan was funded. The bank must approve the amount and have the money available. You owe nothing.';
	if (state.requestStatus === 'opening') return 'The bank is paying out your loan…';
	return `Loan ${state.requestStatus}. It is listed under Your loans.`;
};

const BROWSER_LENDING_SUBMIT_DEPS: LendingSubmitDeps = {
	getAdapter,
	getAppState: () => useApp.getState(),
	resolveApiBase,
	readAccountState,
	requestCreditFacility,
	fetchLendingState,
	waitFor,
	sendEntityTxs,
	getJson,
	postJson,
	now: () => Date.now(),
};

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
	/** The highest rate per term the borrower accepts, in percent. */
	const [rateText, setRateText] = useState('2.5');
	const stateKey = `${hubId}:${wallet.entityId}:${tokenId}`;
	const [snapshot, setSnapshot] = useState<{ key: string; state: LendingState | null; at: number; error: string } | null>(null);
	// Changing selection hides the old result in this render, before effects or HTTP complete.
	const state = snapshot?.key === stateKey ? snapshot.state : null;
	const stateError = snapshot?.key === stateKey ? snapshot.error : '';
	const [loading, setLoading] = useState(false);
	const refreshVersion = useRef(0);
	const [busy, setBusy] = useState(false);
	const [creditDecision, setCreditDecision] = useState('');
	const [loanSheet, setLoanSheet] = useState<'closed' | 'review' | 'sent'>('closed');
	const [submittedRequest, setSubmittedRequest] = useState<{ id: string; owner: string; hub: string; token: number; expiresAt: number } | null>(null);
	const openRequest = submittedRequest?.owner === wallet.entityId && submittedRequest.hub === hubId && submittedRequest.token === tokenId ? submittedRequest : null;
	const requestId = openRequest?.id;
	const hub = hubs.find(account => account.counterpartyId === hubId) ?? null;
	const depositoryAddress = hub?.doc.state.domain.depositoryAddress ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.depositoryAddress;
	const chainId = hub?.doc.state.domain.chainId ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
	const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress, chainId);
	const meta = getTokenMeta(tokenId, tokenCatalog);
	const tokenMetadataVerified = meta.verified === true;
	const displaySymbol = tokenMetadataVerified ? meta.symbol : `Token #${tokenId}`;
	const formatPoolTotal = (value: bigint) => tokenMetadataVerified ? formatMoney(value, meta.decimals) : `${value.toString()} base units`;
	const bankOffer = hub && state ? bankOfferFor(state.terms, hub.doc.state.domain, tokenId, termId, Date.now()) : { kind: 'none' as const };
	const bankTerms = bankOffer.kind === 'active' ? bankOffer.terms : undefined;
	const quotedRate = side === 'lend' ? (bankTerms ? String(bankTerms.savingsInterestBps) : '') : String(Math.round((Number(rateText) || 0) * 100));
	const bankOfferUnavailable = !bankTerms;
	const borrowPreview = side === 'borrow' && tokenMetadataVerified ? previewLendingTerms(amountText, quotedRate, meta.decimals, { termMs: LENDING_TERM_MS[termId], lateMs: bankTerms?.loanLateMs ?? 0 }) : null;
	const bankQuote = borrowPreview?.ok && bankTerms ? previewLendingTerms(amountText, String(bankTerms.loanInterestBps), meta.decimals) : null;
	const loanTerms = borrowPreview?.ok && bankQuote?.ok && bankTerms ? { ...bankQuote, maximum: borrowPreview.maximum, bank: bankTerms } : null;
	const rateTooLow = side === 'borrow' && bankTerms !== undefined && bankTerms.loanInterestBps > Number(quotedRate);
	const saveable = ownMoney(hub?.tokens.find(token => token.tokenId === tokenId)?.derived);
	const savingsRisk = side === 'lend' && hub && bankTerms && tokenMetadataVerified ? previewSavingsRisk(hub, tokenId, amountText, quotedRate, meta.decimals, saveable) : null;
	const interestCover = side === 'borrow' && hub && bankTerms && borrowPreview?.ok ? loanInterestCover(hub, bankTerms, borrowPreview.principal) : null;
	const needsOwnMoney = interestCover !== null && interestCover.missing > 0n;
	const needsRiskConsent = savingsRisk?.ok === true && savingsRisk.requiredLimit > savingsRisk.currentLimit;
	const quoteError = borrowPreview?.ok === false || savingsRisk?.ok === false;
	const needsReceiveCapacity = borrowPreview?.ok === true && borrowPreview.principal > (hub?.tokens.find(token => token.tokenId === tokenId)?.derived.inCapacity ?? 0n);

	useEffect(() => {
		const firstHub = hubs[0];
		if (!hubId && firstHub) setHubId(firstHub.counterpartyId);
	}, [hubs, hubId]);

	useEffect(() => {
		setCreditDecision('');
	}, [side, tokenId, hubId, wallet.entityId]);

	const refresh = useCallback(async (silent = false) => {
		if (!hubId || !wallet.entityId) return;
		const version = ++refreshVersion.current;
		if (!silent) setLoading(true);
		try {
			const next = await fetchLendingState({ hubEntityId: hubId, userEntityId: wallet.entityId, tokenId, ...(requestId ? { requestId } : {}) });
			if (version !== refreshVersion.current) return;
			setSnapshot({ key: stateKey, state: next, at: Date.now(), error: '' });
		} catch (error) {
			if (version !== refreshVersion.current) return;
			const message = error instanceof Error ? error.message : String(error);
			// A missed answer takes nothing off the screen: the last one stays, with its time.
			setSnapshot(last => last?.key === stateKey ? { ...last, error: message } : { key: stateKey, state: null, at: 0, error: message });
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
			toast('The network has not confirmed this currency yet. Try again in a moment.', 'danger');
			return;
		}
		if (!bankTerms || bankOfferUnavailable || needsRiskConsent || needsReceiveCapacity || needsOwnMoney || quoteError) return;
		if (!wallet.signerId || !hubId || !hub) return;
		const coSigned = (wallet.frame?.activeEntity?.core.config.validators.length ?? 1) > 1;
		setBusy(true);
		try {
			const { tx, amount, deposit } = await submitLendingOrder({
				side,
				entityId: wallet.entityId,
				signerId: wallet.signerId,
				hubId,
				hubDomain: hub.doc.state.domain,
				hubJNonce: hub.doc.state.jNonce,
				tokenId,
				termId,
				amountText,
				quotedRate,
				meta,
				bankTerms,
				state,
				coSigned,
				onCreditDecision: setCreditDecision,
			}, BROWSER_LENDING_SUBMIT_DEPS);
			if (tx.type === 'lendingBorrow') {
				setSubmittedRequest({ id: tx.data.requestId, owner: wallet.entityId, hub: hubId, token: tokenId, expiresAt: tx.data.expiresAt });
				setLoanSheet('sent');
			} else if (deposit) {
				const sum = `${formatMoney(amount, meta.decimals)} ${meta.symbol}`;
				const result = deposit.status === 'saved' ? `Saved ${sum} with ${hub.label}.`
					: deposit.status === 'waiting' ? `${coSigned ? 'Your other directors or the bank have' : 'The bank has'} not signed yet. ${sum} stays in your balance until it does and then appears under Your offers. Do not send it again.`
					: `Nothing was saved. ${deposit.reason} ${sum} is still in your balance.`;
				setCreditDecision(result);
				toast(result, deposit.status === 'refused' ? 'danger' : undefined);
			}
			if (deposit?.status !== 'refused') setAmountText('');
			if (tx.type !== 'lendingBorrow') await refresh(true);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setCreditDecision(walletErrorParts(message).sentence);
			toast(message, 'danger');
		} finally {
			setBusy(false);
		}
	};

	const myLoans = state?.loans.filter(loan => loan.borrowerEntityId.toLowerCase() === wallet.entityId) ?? [];
	const myPools = state?.savings.filter(pool => pool.lenderEntityId.toLowerCase() === wallet.entityId) ?? [];
	const signedPositions = hub && !state && stateError ? signedLendingPositions(hub, tokenId) : [];
	const needsApproval = side === 'borrow' && state && hub && borrowPreview?.ok &&
		!hasBorrowingFacility(
			state,
			{ entityId: wallet.entityId, tokenId, termId, hubJNonce: hub.doc.state.jNonce },
			borrowPreview.principal,
			Date.now(),
		);

	return (
		<div className="screen fade-in">
			<PageHead
				title="Lending"
				parent={HOME}
				actions={
					<details className="ux-help">
						<summary>?</summary>
						<p className="note">{walletHelp['lendingBalance']}</p>
					</details>
				}
			/>
			<BankRequests wallet={wallet} />
			{wallet.frame?.activeEntity?.core.profile?.isHub === true && <BankLendingPolicy wallet={wallet} />}
			{loanSheet === 'review' && loanTerms && <LoanReview terms={loanTerms} meta={meta} notice={creditDecision} busy={busy} onConfirm={() => void submit()} onClose={() => setLoanSheet('closed')} />}
			{loanSheet === 'sent' && openRequest && <LoanReceipt loan={myLoans.find(loan => loan.requestId === openRequest.id && loan.status !== 'opening')} meta={meta} hubLabel={hub?.label ?? 'the bank'}
				status={requestText(state, openRequest.id, openRequest.expiresAt, !stateError)} onClose={() => setLoanSheet('closed')} />}
			<div className="two-col">
				<div>
					{hub && <BankAnswers requests={state?.requests} kind="loan" bank={hub.label} catalog={tokenCatalog} stands={request => request.termId !== 'credit' &&
						hasBorrowingFacility(state, { entityId: wallet.entityId, tokenId: request.tokenId, termId: request.termId, hubJNonce: hub.doc.state.jNonce }, request.amount, Date.now())} />}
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
											<span className="s">Bank</span>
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
								<button type="button" role="tab" aria-selected={side === 'lend'} className={side === 'lend' ? 'active' : ''} onClick={() => setSide('lend')} data-testid="lend-side-lend">
									Lend
								</button>
								<button type="button" role="tab" aria-selected={side === 'borrow'} className={side === 'borrow' ? 'active' : ''} onClick={() => setSide('borrow')} data-testid="lend-side-borrow">
									Borrow
								</button>
							</div>
							<div className="field">
								<div className="field-head">
									<span className="field-label">{side === 'lend' ? 'Amount to lend' : 'Amount to borrow'}</span>
									{side === 'lend' && tokenMetadataVerified && saveable > 0n ? (
										<button
											type="button"
											className="btn quiet num"
											style={{ fontSize: 12 }}
											onClick={() => setAmountText(amountInputText(saveable, meta.decimals))}
											data-testid="lend-max"
										>
											Max {formatMoney(saveable, meta.decimals)} {meta.symbol}
										</button>
									) : null}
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
									<span className="field-label">{side === 'lend' ? 'Rate' : 'Highest rate you accept'}</span>
									{side === 'borrow' && bankTerms ? <span className="note" data-testid="lending-bank-approval">The bank charges {percentOf(bankTerms.loanInterestBps)} for this term</span> : null}
								</div>
								<div className="field-row">
									<input className="input" inputMode="decimal" readOnly={side === 'lend'} placeholder={bankOffer.kind === 'not-lending' ? 'Not offered' : 'No offer'}
										value={side === 'borrow' ? rateText : quotedRate && String(Number(quotedRate) / 100)} data-testid="lend-rate"
										onChange={event => { const next = event.target.value.replace(',', '.'); if (RATE_INPUT.test(next)) setRateText(next); }} />
									<span className="muted">{termId === 'demand' ? '% per year' : '% for the term'}</span>
								</div>
							</div>
							{bankOfferUnavailable && <p className="note" data-testid="lending-bank-terms">{!state
								? stateError ? 'The bank does not answer right now, so its offer is not known.' : 'Reading the offer of the bank…'
								: bankOffer.kind === 'not-lending'
								? side === 'lend' ? `This bank does not take ${displaySymbol} savings for this term.` : `This bank does not lend ${displaySymbol} for this term.`
								: 'This bank has not published an offer for this asset and term yet.'}</p>}
							{needsApproval && <p className="note" data-testid="lending-no-facility">The bank has not approved this amount for you yet. It decides when you ask.</p>}
							{borrowPreview?.ok === false && <p role="alert">{borrowPreview.error}</p>}
							{rateTooLow && <p className="note" data-testid="lending-rate-too-low">The bank charges more than the highest rate you accept. Raise it to borrow.</p>}
							{interestCover && needsOwnMoney && <p role="alert" data-testid="lending-needs-own-money">
								The interest of this loan can reach {formatMoney(interestCover.interest, meta.decimals)} {meta.symbol}. The bank can pay it out only when you have that much of your own in this account.
								{' '}You need {formatMoney(interestCover.missing, meta.decimals)} {meta.symbol} more: receive it first, or ask the bank for a credit limit.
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
								chainId={hub?.doc.state.domain.chainId}
								currentLimit={savingsRisk.currentLimit} requiredLimit={savingsRisk.requiredLimit}
								disabled={busy || !wallet.signerId || Boolean(hub?.disputed)}
							/>}
							{!tokenMetadataVerified && <p className="note" role="alert">Token #{tokenId} is not verified on this network, so amounts cannot be shown.</p>}
							<button type="button" className="btn primary" disabled={!tokenMetadataVerified || bankOfferUnavailable || busy || !commandReady || !amountText.trim() || !hubId || quoteError || rateTooLow || needsRiskConsent || needsReceiveCapacity || needsOwnMoney} onClick={() => { if (side === 'lend') void submit(); else { setCreditDecision(''); setLoanSheet('review'); } }} data-testid="lend-submit">
								{busy ? 'Sending…' : side === 'lend' ? 'Save with this bank' : 'Review loan'}
							</button>
							{creditDecision && <p role="status" data-testid="credit-officer-decision">{creditDecision}</p>}
							{openRequest && <p role="status" data-testid="lending-request-status">{requestText(state, openRequest.id, openRequest.expiresAt, !stateError)}</p>}
							<div className="field-head" style={{ marginTop: 10 }}>
								<span className="note" style={{ margin: 0 }}>
									{side === 'lend'
										? termId === 'demand' ? 'Withdraw any time · simple interest up to 1 yr' : 'Principal + fixed return at maturity'
										: 'The bank must approve you · interest counts only for the time used'}
								</span>
								<details className="ux-help">
									<summary>?</summary>
									<p className="note">
										{side === 'lend'
											? termId === 'demand'
												? 'Withdraw at any time with the interest earned so far. Each signed rate covers up to 1 year; renewal needs both sides online.'
												: 'Withdraw early and you get your money back without the interest of this term.'
											: 'The bank pays the loan into your balance once. Your credit limit stays the same.'}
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
							<div className="note" role="status" style={{ color: 'var(--debt)' }} data-testid="lending-state-error">
								{stateError.includes('HTTP API') ? 'Connect to a hosted hub to load live lending pools.' : <ErrorText message={stateError} />}
								{state && snapshot && <p>What you see is the last answer of the bank, from {new Date(snapshot.at).toLocaleTimeString()}.</p>}
							</div>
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
					{signedPositions.length > 0 && (
						<div className="card" data-testid="lending-signed-positions">
							<h3 className="caps">Signed in your account</h3>
							{signedPositions.map(row => (
								<p key={row.id}>
									{row.saved ? 'You saved' : 'You borrowed'} {formatPoolTotal(row.principal)} {displaySymbol}
									{row.endsAt === null ? ', on demand.' : `, until ${new Date(row.endsAt).toLocaleString()}.`}
								</p>
							))}
							<p className="note">Both sides signed this, so it holds while the bank does not answer. You can withdraw or repay here when it answers again.</p>
						</div>
					)}
					{myPools.length > 0 ? (
						<div className="card">
							<h3 className="caps">Your offers</h3>
							{myPools.map((pool, index) => (
								<div key={pool.positionId}>
								<div className={`row${index === 0 ? ' first' : ''}`}>
									<span className="rt">
										<TokenIcon tokenId={pool.tokenId} catalog={tokenCatalog} />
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
										<TokenIcon tokenId={loan.tokenId} catalog={tokenCatalog} />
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
