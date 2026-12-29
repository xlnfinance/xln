import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { LENDING_TERM_MS } from '@xln/core/books/lend/state';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import { HOME, PageHead } from '../components/PageHead';
import { BankAnswers, bankAnswerText, keptRequest, loanRequestText } from '../components/BankAnswer';
import { BankRequests } from '../components/BankRequests';
import { LendingPositionSummary } from '../components/LendingPositionSummary';
import { accountChoices, tokenChoices } from '../components/choices';
import { TokenMark } from '../components/Marks';
import { Picker } from '../components/Picker';
import { LendingClose } from '../components/LendingClose';
import { LendingRepay } from '../components/LendingRepay';
import { LendingRiskConsent } from '../components/LendingRiskConsent';
import { LoanReceipt, LoanReview } from '../components/LoanSheet';
import { BankLendingPolicy } from '../components/BankLendingPolicy';
import { ErrorText, reactWalletErrorParts } from '../components/ErrorText';
import { ReceiveCapacity } from '../components/ReceiveCapacity';
import { walletHelp } from '@xln/frontend/lib/utils/ui/walletHelp';
import { getAdapter } from '../runtime/adapter';
import { requestCreditFacility } from '../runtime/credit-officer/request';
import { getJson, postJson, resolveApiBase } from '../runtime/http';
import { useAnswer, useSending } from '../runtime/open-forms';
import { useApp } from '../runtime/store';
import { signedLendingPositions } from '../runtime/financial/lending-balance';
import { fetchAllHubLendingStates, fetchLendingState, type HubLendingStateResult } from '../runtime/financial/lending-http';
import { hasBorrowingFacility, submitLendingOrder, type LendingSubmitDeps } from '../runtime/financial/lending-submit';
import { passedLimit, receiveLane } from '../runtime/financial/receive-capacity';
import { readAccountState } from '../runtime/financial/swap';
import { amountInputText, formatLimit, formatMoney } from '../runtime/format';
import { useStartToken, catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs, waitFor } from '../runtime/tx';
import { useWallet } from '../runtime/views';
import {
	LENDING_TERMS,
	borrowRateCeiling,
	loanInterestCover,
	ownMoney,
	previewLendingTerms,
	previewSavingsRisk,
	bankOfferFor,
	percentOf,
	type LendingState,
	type TermId,
} from '../runtime/financial/lending';
import { Loading } from '../components/Loading';
import { useI18n } from '../i18n/useI18n';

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
	const { t } = useI18n();
	const amountId = useId();
	const rateId = useId();
	const rateErrorId = useId();
	const externalWallet = useApp(s => s.externalWallet);
	const rawCatalog = useApp(s => s.tokenCatalog);
	const entityId = useApp(s => s.activeEntityId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);
	const selectedTokenId = useStartToken(wallet);
	const hubs = useMemo(() => wallet.accounts.filter(account => account.isHub), [wallet.accounts]);
	const [hubId, setHubId] = useAnswer('lend.hubId', '');
	const [chosenTokenId, setTokenId] = useAnswer<number | null>('lend.tokenId', null);
	const tokenId = chosenTokenId ?? selectedTokenId;
	const [side, setSide] = useAnswer<'lend' | 'borrow'>('lend.side', 'lend');
	const [amountText, setAmountText] = useAnswer('lend.amountText', '');
	const [lendTermId, setLendTermId] = useAnswer<TermId>('lend.lendTermId', 'demand');
	const [borrowTermId, setBorrowTermId] = useAnswer<TermId>('lend.borrowTermId', '1d');
	const termId = side === 'lend' ? lendTermId : borrowTermId;
	const setTermId = side === 'lend' ? setLendTermId : setBorrowTermId;
	const stateKey = `${hubId}:${wallet.entityId}:${tokenId}`;
	// A ceiling belongs to this borrower, bank, asset and term. An emptied field is also an answer.
	const rateKey = `${stateKey}:${borrowTermId}`;
	const [ceilings, setCeilings] = useAnswer<Readonly<Record<string, string>>>('lend.ceilings', {});
	const rateText = ceilings[rateKey];
	const [snapshot, setSnapshot] = useState<{ key: string; state: LendingState | null; at: number; error: string } | null>(null);
	// Changing selection hides the old result in this render, before effects or HTTP complete.
	const state = snapshot?.key === stateKey ? snapshot.state : null;
	const stateError = snapshot?.key === stateKey ? snapshot.error : '';
	const [loading, setLoading] = useState(false);
	const refreshVersion = useRef(0);
	const [busy, setBusy] = useState(false);
	const [finishedOpen, setFinishedOpen] = useState(false);
	useSending(busy);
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
	const ceiling = side === 'borrow' ? borrowRateCeiling(rateText) : null;
	const quotedRate = side === 'lend' ? (bankTerms ? String(bankTerms.savingsInterestBps) : '') : ceiling?.ok ? String(ceiling.bps) : '';
	const bankOfferUnavailable = !bankTerms;
	const borrowPreview = ceiling?.ok && tokenMetadataVerified ? previewLendingTerms(amountText, quotedRate, meta.decimals, { termMs: LENDING_TERM_MS[termId], lateMs: bankTerms?.loanLateMs ?? 0 }) : null;
	const bankQuote = borrowPreview?.ok && bankTerms ? previewLendingTerms(amountText, String(bankTerms.loanInterestBps), meta.decimals) : null;
	const loanTerms = borrowPreview?.ok && bankQuote?.ok && bankTerms ? { ...bankQuote, maximum: borrowPreview.maximum, bank: bankTerms } : null;
	const rateTooLow = ceiling?.ok === true && bankTerms !== undefined && bankTerms.loanInterestBps > ceiling.bps;
	const hubToken = hub?.tokens.find(token => token.tokenId === tokenId);
	const saveable = ownMoney(hubToken?.derived);
	const savingsRisk = side === 'lend' && hub && bankTerms && tokenMetadataVerified ? previewSavingsRisk(hub, tokenId, amountText, quotedRate, meta.decimals, saveable) : null;
	const interestCover = side === 'borrow' && hub && bankTerms && borrowPreview?.ok ? loanInterestCover(hub, bankTerms, borrowPreview.principal) : null;
	const needsOwnMoney = interestCover !== null && interestCover.missing > 0n;
	const needsRiskConsent = savingsRisk?.ok === true && savingsRisk.requiredLimit > savingsRisk.currentLimit;
	const quoteError = (side === 'borrow' && !ceiling?.ok) || borrowPreview?.ok === false || savingsRisk?.ok === false;
	const receiveAvailable = hub && hubToken ? receiveLane(hubToken, hub.creditorPolicy).incoming : 0n;
	const needsReceiveCapacity = borrowPreview?.ok === true && borrowPreview.principal > receiveAvailable;
	const receiveLimitReason =
		side === 'borrow' && hub && borrowPreview?.ok && needsReceiveCapacity
			? passedLimit(hub.creditorPolicy, hubToken, tokenId, borrowPreview.principal, {
					referenceTokens: wallet.frame?.activeEntity?.core?.config?.jurisdiction?.usdReferenceTokens,
					catalog: tokenCatalog,
				})
			: null;

	const hubChoices = accountChoices(hubs, account => tokenMetadataVerified
		? { fact: `${formatLimit(ownMoney(account.tokens.find(token => token.tokenId === tokenId)?.derived), meta.decimals)} ${meta.symbol}` } : {});
	const hubTokens = tokenChoices((hub?.tokens ?? []).map(token => token.tokenId), tokenCatalog, (id, { decimals, verified }) => verified
		? { fact: formatLimit(ownMoney(hub?.tokens.find(token => token.tokenId === id)?.derived), decimals) } : {});

	useEffect(() => {
		const firstHub = hubs[0];
		if (firstHub && !hubs.some(account => account.counterpartyId === hubId)) setHubId(firstHub.counterpartyId);
	}, [hubs, hubId, setHubId]);

	useEffect(() => {
		setCreditDecision('');
	}, [side, stateKey, termId]);

	useEffect(() => {
		if (side !== 'borrow' || !bankTerms || rateText !== undefined) return;
		// Suggest a ceiling once. A new bank quote must never raise it.
		const defaultBps = Math.max(bankTerms.loanInterestBps, Math.min(10_000, Math.ceil(bankTerms.loanInterestBps * 1.25)));
		const formatted = (defaultBps / 100).toFixed(2).replace(/\.?0+$/, '');
		setCeilings(previous => previous[rateKey] === undefined ? { ...previous, [rateKey]: formatted || '0.01' } : previous);
	}, [side, bankTerms, rateText, rateKey, setCeilings]);

	useEffect(() => {
		if (rateTooLow && loanSheet === 'review') setLoanSheet('closed');
	}, [rateTooLow, loanSheet]);

	const [hubOffers, setHubOffers] = useState<HubLendingStateResult[]>([]);
	const hubIdsKey = hubs.map(account => account.counterpartyId).join(',');
	useEffect(() => {
		if (hubs.length <= 1 || !wallet.entityId) {
			setHubOffers([]);
			return;
		}
		let stopped = false;
		const loadOffers = async (): Promise<void> => {
			const results = await fetchAllHubLendingStates({
				hubEntityIds: hubs.map(account => account.counterpartyId),
				userEntityId: wallet.entityId,
				tokenId,
			});
			if (!stopped) setHubOffers(results);
		};
		void loadOffers();
		const timer = window.setInterval(() => {
			if (document.visibilityState === 'visible') void loadOffers();
		}, 10_000);
		return () => {
			stopped = true;
			window.clearInterval(timer);
		};
	}, [hubIdsKey, wallet.entityId, tokenId]);
	const rankedHubOffers = useMemo(() => {
		if (hubs.length <= 1) return [];
		const now = Date.now();
		return hubs
			.map(account => {
				const entry = hubOffers.find(item => item.hubEntityId === account.counterpartyId);
				const offer = entry?.ok ? bankOfferFor(entry.state.terms, account.doc.state.domain, tokenId, termId, now) : null;
				const terms = offer?.kind === 'active' ? offer.terms : null;
				const bps = terms ? (side === 'lend' ? terms.savingsInterestBps : terms.loanInterestBps) : null;
				return { account, entry, terms, bps };
			})
			.sort((left, right) => {
				if (left.bps === null && right.bps === null) return 0;
				if (left.bps === null) return 1;
				if (right.bps === null) return -1;
				return side === 'lend' ? right.bps - left.bps : left.bps - right.bps;
			});
	}, [hubs, hubOffers, tokenId, termId, side]);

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
			toast('The Jurisdiction has not confirmed this currency yet. Try again in a moment.', 'danger');
			return;
		}
		if (!bankTerms || bankOfferUnavailable || rateTooLow || needsRiskConsent || needsReceiveCapacity || needsOwnMoney || quoteError) return;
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
				// From here the bank speaks about this request, not the check before it.
				setCreditDecision('');
			} else if (deposit) {
				const sum = `${formatMoney(amount, meta.decimals)} ${meta.symbol}`;
				const result = deposit.status === 'saved' ? `Saved ${sum} with ${hub.label}.`
					: deposit.status === 'waiting' ? `${coSigned ? 'Your other directors or the hub have' : 'The hub has'} not signed yet. ${sum} stays in your balance until it does and then appears under Your savings. Do not send it again.`
					: `Nothing was saved. ${deposit.reason} ${sum} is still in your balance.`;
				setCreditDecision(result);
				toast(result, deposit.status === 'refused' ? 'danger' : undefined);
			}
			if (deposit?.status !== 'refused') setAmountText('');
			if (tx.type !== 'lendingBorrow') await refresh(true);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setCreditDecision(reactWalletErrorParts(message).sentence);
			toast(message, 'danger');
		} finally {
			setBusy(false);
		}
	};

	const poolTotals = state?.totalsByToken.find(row => row.tokenId === tokenId);
	const myLoans = state?.loans.filter(loan => loan.borrowerEntityId.toLowerCase() === wallet.entityId) ?? [];
	const myPools = state?.savings.filter(pool => pool.lenderEntityId.toLowerCase() === wallet.entityId) ?? [];
	const activePools = myPools.filter(pool => pool.status !== 'closed' && pool.status !== 'disputed');
	const finishedPools = myPools.filter(pool => pool.status === 'closed' || pool.status === 'disputed');
	const signedPositions = hub && !state && stateError ? signedLendingPositions(hub, tokenId) : [];
	const stands = (request: LendingRequest): boolean => hub !== null && request.termId !== 'credit' &&
		hasBorrowingFacility(state, { entityId: wallet.entityId, tokenId: request.tokenId, termId: request.termId, hubJNonce: hub.doc.state.jNonce }, request.amount, Date.now());
	const bankName = hub?.label ?? 'the hub';
	const requestStatus = openRequest
		? loanRequestText(state, openRequest, !stateError, request => bankAnswerText(request, bankName, tokenCatalog, stands(request)))
		: null;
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
				title={t('lending.title')}
				parent={HOME}
				actions={
					<div className="segc" role="tablist">
						<button type="button" role="tab" aria-selected={side === 'lend'} className={side === 'lend' ? 'active' : ''} onClick={() => setSide('lend')} data-testid="lend-side-lend">
							Lend
						</button>
						<button type="button" role="tab" aria-selected={side === 'borrow'} className={side === 'borrow' ? 'active' : ''} onClick={() => setSide('borrow')} data-testid="lend-side-borrow">
							Borrow
						</button>
					</div>
				}
			/>
			<BankRequests wallet={wallet} />
			{wallet.frame?.activeEntity?.core.profile?.isHub === true && <BankLendingPolicy wallet={wallet} />}
			{loanSheet === 'review' && loanTerms && !rateTooLow && <LoanReview terms={loanTerms} meta={meta} notice={creditDecision} busy={busy} onConfirm={() => void submit()} onClose={() => setLoanSheet('closed')} />}
			{loanSheet === 'sent' && openRequest && requestStatus && <LoanReceipt loan={myLoans.find(loan => loan.requestId === openRequest.id && loan.status !== 'opening')} meta={meta} hubLabel={bankName}
				status={requestStatus} onClose={() => setLoanSheet('closed')} />}
			{hub && <BankAnswers requests={state?.requests} kind="loan" bank={hub.label} catalog={tokenCatalog} stands={stands} />}
			<div className="form-page">
				<div className="card form">
					{hubs.length === 0 ? (
						<p className="note">Lending runs through a hub. Open an account with one first.</p>
					) : (
						<>
							{rankedHubOffers.length > 1 && (
								<div className="field" data-testid="lend-hub-offers">
									<div className="field-head">
										<span className="field-label">Offers across {rankedHubOffers.length} hubs</span>
										<span className="note">{side === 'lend' ? 'Best savings rate first' : 'Lowest borrow rate first'}</span>
									</div>
									<div style={{ display: 'grid', gap: 6 }}>
										{rankedHubOffers.map(({ account, entry, terms, bps }) => {
											const selected = account.counterpartyId === hubId;
											return (
												<button
													key={account.counterpartyId}
													type="button"
													className={`btn${selected ? ' primary' : ''}`}
													style={{ justifyContent: 'space-between', textAlign: 'left', minHeight: 40 }}
													onClick={() => setHubId(account.counterpartyId)}
													data-testid={`lend-offer-${account.counterpartyId}`}
												>
													<span>{account.label}</span>
													<span className="num">
														{bps !== null && terms
															? `${percentOf(bps)}${termId === 'demand' ? ' / yr' : ' / term'}`
															: entry?.ok === false ? 'Offline' : entry ? 'No offer' : 'Loading…'}
													</span>
												</button>
											);
										})}
									</div>
								</div>
							)}
							<div className="picker-pair">
								<div className="field">
									<span className="field-label">Hub</span>
									<Picker label="Hub" choices={hubChoices} value={hubId} onChange={setHubId} testId="lend-hub" />
								</div>
								<div className="field">
									<span className="field-label">Token</span>
									<Picker label="Token" choices={hubTokens} value={tokenId} onChange={setTokenId} testId="lend-token" />
								</div>
							</div>
							<div className="field">
								<div className="field-head">
									<label className="field-label" htmlFor={amountId}>{side === 'lend' ? 'Amount to lend' : 'Amount to borrow'}</label>
									{side === 'lend' && tokenMetadataVerified && saveable > 0n ? (
										<button
											type="button"
											className="btn quiet num"
											onClick={() => setAmountText(amountInputText(saveable, meta.decimals))}
											data-testid="lend-max"
										>
											Max {formatLimit(saveable, meta.decimals)} {meta.symbol}
										</button>
									) : null}
								</div>
								<div className="field-row">
									<input id={amountId} className="input big" placeholder="0.00" inputMode="decimal" value={amountText} onChange={event => setAmountText(event.target.value)} data-testid="lend-amount" />
									<span className="muted">{displaySymbol}</span>
								</div>
							</div>
							<div className="field">
								<span className="field-label">Term</span>
								<div className="segc" role="group" aria-label="Term">
									{LENDING_TERMS.filter(entry => side === 'lend' || entry.id !== 'demand').map(entry => (
										<button key={entry.id} type="button" className={termId === entry.id ? 'active' : ''} aria-pressed={termId === entry.id} onClick={() => setTermId(entry.id)}>
											{entry.label}
										</button>
									))}
								</div>
							</div>
							<div className="field">
								<div className="field-head">
									<label className="field-label" htmlFor={rateId}>{side === 'lend' ? 'Rate' : 'Highest rate you accept'}</label>
									{side === 'borrow' && bankTerms ? <span className="note" data-testid="lending-bank-approval">The hub charges {percentOf(bankTerms.loanInterestBps)} for this term</span> : null}
								</div>
								<div className="field-row">
									<input id={rateId} className="input" inputMode="decimal" readOnly={side === 'lend'} placeholder={!state && !stateError ? '' : bankOffer.kind === 'not-lending' ? 'Not offered' : 'No offer'}
										value={side === 'borrow' ? rateText ?? '' : quotedRate && String(Number(quotedRate) / 100)} data-testid="lend-rate"
										aria-invalid={ceiling?.ok === false}
										aria-describedby={ceiling?.ok === false ? rateErrorId : undefined}
										onChange={event => {
											const next = event.target.value.replace(',', '.');
											setCeilings(previous => ({ ...previous, [rateKey]: next }));
										}} />
									<span className="muted">{termId === 'demand' ? '% per year' : '% for the term'}</span>
								</div>
								{ceiling?.ok === false && <p role="alert" id={rateErrorId}>{ceiling.error}</p>}
							</div>
							{bankOfferUnavailable && <p className="note" data-testid="lending-bank-terms">{!state
								? stateError ? 'The hub does not answer right now, so its offer is not known.' : <Loading size="line" label="Reading the offer of the hub…" />
								: bankOffer.kind === 'not-lending'
								? side === 'lend' ? `This hub does not take ${displaySymbol} savings for this term.` : `This hub does not lend ${displaySymbol} for this term.`
								: 'This hub has not published an offer for this asset and term yet.'}</p>}
							{needsApproval && <p className="note" data-testid="lending-no-facility">The hub has not approved this amount for you yet. It decides when you ask.</p>}
							{borrowPreview?.ok === false && <p role="alert">{borrowPreview.error}</p>}
							{rateTooLow && <p className="note" data-testid="lending-rate-too-low">The hub charges more than the highest rate you accept. Raise it to borrow.</p>}
							{interestCover && needsOwnMoney && <p role="alert" data-testid="lending-needs-own-money">
								The interest of this loan can reach {formatMoney(interestCover.interest, meta.decimals)} {meta.symbol}. The hub can pay it out only when you have that much of your own in this account.
								{' '}You need {formatMoney(interestCover.missing, meta.decimals)} {meta.symbol} more: receive it first, or ask the hub for a credit limit.
							</p>}
							{savingsRisk?.ok === false && <p role="alert">{savingsRisk.error}</p>}
							{hub && borrowPreview?.ok && <ReceiveCapacity
								account={hub.doc.state} ownerEntityId={wallet.entityId} signerId={wallet.signerId}
								counterpartyEntityId={hubId} accountLabel={hub.label} jurisdiction={wallet.jurisdiction}
								tokenId={tokenId} requiredAmount={borrowPreview.principal} disabled={busy || hub.disputed}
							/>}
							{receiveLimitReason && <p className="note" role="alert" data-testid="lending-receive-limit">
								{hub?.label} would owe you more than your limit of {receiveLimitReason}. Raise the limit or borrow less.
							</p>}
							{needsRiskConsent && savingsRisk?.ok && <LendingRiskConsent
								entityId={wallet.entityId} signerId={wallet.signerId} hubId={hubId} tokenId={tokenId}
								depositoryAddress={hub?.doc.state.domain.depositoryAddress}
								chainId={hub?.doc.state.domain.chainId}
								currentLimit={savingsRisk.currentLimit} requiredLimit={savingsRisk.requiredLimit}
								disabled={busy || !wallet.signerId || Boolean(hub?.disputed)}
							/>}
							{!tokenMetadataVerified && <p className="note" role="alert">Token #{tokenId} is not verified on this network, so amounts cannot be shown.</p>}
							<button type="button" className="btn primary" disabled={!tokenMetadataVerified || !wallet.signerId || !hub || hub.disputed || bankOfferUnavailable || busy || !commandReady || !amountText.trim() || !hubId || quoteError || rateTooLow || needsRiskConsent || needsReceiveCapacity || needsOwnMoney} onClick={() => { if (side === 'lend') void submit(); else { setCreditDecision(''); setLoanSheet('review'); } }} data-testid="lend-submit">
								{busy ? 'Sending…' : side === 'lend' ? `Lend ${displaySymbol} with ${bankName}` : 'Review loan'}
							</button>
							{creditDecision && <p role="status" data-testid="credit-officer-decision">{creditDecision}</p>}
							{requestId && requestStatus && !keptRequest(state, requestId) && <p role="status" data-testid="lending-request-status">{requestStatus}</p>}
							<p className="note">
								{side === 'lend'
									? termId === 'demand'
										? 'Withdraw at any time with the simple interest earned so far. A signed rate holds for up to 1 year; both sides must be online to renew it.'
										: 'At the end of the term you get your money and a fixed return. Withdraw earlier and you get your money without the interest of this term.'
									: 'The hub must approve you. Interest counts only for the time used. The hub pays the loan into your balance once; your credit limit stays the same.'}
							</p>
						</>
					)}
				</div>
				<div className="form-side">
					{signedPositions.length > 0 && (
						<section data-testid="lending-signed-positions">
							<div className="sect"><h3>Signed in your account</h3></div>
							<div className="card">
							{signedPositions.map(row => (
								<p key={row.id}>
									{row.saved ? 'You saved' : 'You borrowed'} {formatPoolTotal(row.principal)} {displaySymbol}
									{row.endsAt === null ? ', on demand.' : `, until ${new Date(row.endsAt).toLocaleString()}.`}
								</p>
							))}
							<p className="note">Both sides signed this, so it holds while the hub does not answer. You can withdraw or repay here when it answers again.</p>
							</div>
						</section>
					)}
					{activePools.length > 0 ? (
						<section>
							<div className="sect"><h3>Your savings</h3></div>
							<div className="card orders">
							{activePools.map(pool => (
								<div key={pool.positionId} className="row">
									<span className="rt">
										<TokenMark tokenId={pool.tokenId} catalog={tokenCatalog} />
										<LendingPositionSummary row={pool} catalog={tokenCatalog} />
									</span>
									{pool.rateExpiresAt !== null && <p className="note" data-testid="savings-rate-coverage">{pool.rateExpiresAt <= Date.now() ? 'The signed rate has ended. The hub still owes you what you saved and the interest so far. More interest needs a new signed rate.' : `The signed rate ends ${new Date(pool.rateExpiresAt).toLocaleString()}. A new one never makes you risk more than you accepted.`}</p>}
									<LendingClose pool={pool} wallet={wallet} hubClock={state?.hubClock} bankAheadMs={state?.bankAheadMs} onSubmitted={() => { setFinishedOpen(true); void refresh(); }} />
								</div>
							))}
							</div>
						</section>
					) : null}
					{finishedPools.length > 0 ? (
						<details className="disclosure" open={finishedOpen} onToggle={event => setFinishedOpen(event.currentTarget.open)} data-testid="lending-finished-savings">
							<summary>Finished ({finishedPools.length})</summary>
							<div className="card orders">
							{finishedPools.map(pool => (
								<div key={pool.positionId} className="row">
									<span className="rt">
										<TokenMark tokenId={pool.tokenId} catalog={tokenCatalog} />
										<LendingPositionSummary row={pool} catalog={tokenCatalog} />
									</span>
									<LendingClose pool={pool} wallet={wallet} hubClock={state?.hubClock} bankAheadMs={state?.bankAheadMs} onSubmitted={() => { setFinishedOpen(true); void refresh(); }} />
								</div>
							))}
							</div>
						</details>
					) : null}
					{myLoans.length > 0 ? (
						<section>
							<div className="sect"><h3>Your loans</h3></div>
							<div className="card orders">
							{myLoans.map(loan => (
								<div key={loan.loanId} className="row">
									<span className="rt">
										<TokenMark tokenId={loan.tokenId} catalog={tokenCatalog} />
										<LendingPositionSummary row={loan} catalog={tokenCatalog} />
									</span>
									<LendingRepay loan={loan} wallet={wallet} onSubmitted={() => void refresh()} />
								</div>
							))}
							</div>
						</section>
					) : null}
					<section data-testid="lending-state" data-ready={state !== null ? 'yes' : 'no'}>
						<div className="sect">
							<h3>{hub ? `All customers of ${hub.label}` : 'All customers of the hub'}</h3>
							<button type="button" className="btn" onClick={() => void refresh()} disabled={loading}>
								Refresh
							</button>
						</div>
						<div className="card figures">
						{stateError ? (
							<div className="note" role="status" data-testid="lending-state-error">
								{stateError.includes('HTTP API') ? 'This hub does not publish its pool here.' : <ErrorText message={stateError} />}
								{state && snapshot && <p>What you see is the last answer of the hub, from {new Date(snapshot.at).toLocaleTimeString()}.</p>}
							</div>
						) : null}
						{poolTotals ? (
							<>
								<div>
									<span>Saved here</span>
									<span>{formatPoolTotal(poolTotals.savingsPrincipalAmount)}</span>
								</div>
								<div>
									<span>Lent out</span>
									<span>{formatPoolTotal(poolTotals.loanPrincipalAmount)}</span>
								</div>
								<div>
									<span>Lent out, not in default</span>
									<span>{formatPoolTotal(poolTotals.activePrincipalAmount)}</span>
								</div>
							</>
						) : stateError ? null : loading ? <Loading rows={2} label="Reading the pool…" /> : (
							<p className="note">This hub has published no pool yet.</p>
						)}
						</div>
						<details className="disclosure">
							<summary>How lending counts in your total</summary>
							<p className="note">{walletHelp['lendingBalance']}</p>
						</details>
					</section>
				</div>
			</div>
		</div>
	);
}
