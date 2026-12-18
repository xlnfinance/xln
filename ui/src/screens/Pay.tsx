import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolvePayRecipient, invoiceNote, assertInvoiceJurisdiction } from './pay-intent';
import { fixedCheckout, invoiceRoutes, routeKey, routeSelection, WALLET_PAYMENT_HINT } from './invoice-checkout';
import { PaymentRoutes, useRouteTimings } from './PaymentRoutes';
import { normalizeXlnHandle, resolveXlnHandle, type HandleResolution } from '../runtime/handles';
import { HOME, PageHead } from '../components/PageHead';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { PaymentDeliveryMode } from '@xln/core/node/api/public/runtime-module';
import { parseXlnInvoice, type ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { DeltaBar, DeltaCaption } from '../components/Bars';
import { Icon } from '../components/Icons';
import { HoldConfirmButton } from '../components/HoldConfirmButton';
import { ScanSheet } from '../components/ScanSheet';
import { TokenIcon, TokenPicker } from '../components/TokenPicker';
import { PaymentTopUp } from '../components/PaymentTopUp';
import { loadStackJurisdictions } from '../runtime/hosted';
import { resolveSiteBase } from '../runtime/http';
import { nativeInvoiceJurisdictionKeys } from '../native/payment-request';
import { jurisdictionRef } from '../runtime/financial/swap';
import { paymentMode } from '../runtime/financial/payment-funding';
import { feeText, usdOf } from '../runtime/financial/prices';
import { accountNetBalance } from '@xln/frontend/lib/utils/ui/accountBalance';
import { useApp } from '../runtime/store';
import { peekXLN } from '../runtime/xln-loader';
import { DELIVERY_OPTIONS, eligibleRoutes, quotePaymentRoutes, routeModeError, submitPayment, type PaymentRouteQuote } from '../runtime/financial/payments';
import { amountInputText, formatExactMoney, formatMoney, formatLimit, parseAmount, shortId, signableAmount } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { displayEntityName, useWallet, type AccountView } from '../runtime/views';

/** Re-ask a route quote that is retryable or found no route, with doubling delays up to the cap:
 * each attempt re-syncs gossip profiles from the relay, so an unknown target must not poll it at 1 Hz. */
const QUOTE_RETRY_MS = 1_000;
const QUOTE_RETRY_MAX_MS = 30_000;
const INVOICE_REFRESH_MS = 15_000;

const looksLikeInvoice = (text: string): boolean => {
	const value = text.trim();
	if (value.startsWith('xln://') || value.startsWith('http://') || value.startsWith('https://')) return true;
	const qIndex = value.indexOf('?');
	if (qIndex <= 0) return false;
	const head = value.slice(0, qIndex);
	return head.startsWith('0x') || normalizeXlnHandle(head) !== null;
};

export function Pay() {
	const navigate = useNavigate();
	const location = useLocation();
	const [params] = useSearchParams();
	const entityId = useApp(s => s.activeEntityId);
	const selectedTokenId = useApp(s => s.selectedTokenId);
	const setSelectedTokenId = useApp(s => s.setSelectedTokenId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);

	const [toText, setToText] = useState(params.get('to')?.toLowerCase() ?? '');
	const [pickedEntityId, setPickedEntityId] = useState<string | null>(null);
	const [toFocused, setToFocused] = useState(false);
	const [invoice, setInvoice] = useState<ParsedXlnInvoice | null>(null);
	const [invoiceError, setInvoiceError] = useState<string | null>(null);
	const [handleResolution, setHandleResolution] = useState<HandleResolution | null>(null);
	const [amountText, setAmountText] = useState(params.get('amount') ?? '');
	const [tokenId, setTokenId] = useState(Number(params.get('token') ?? selectedTokenId) || selectedTokenId);
	const [deliveryMode, setDeliveryMode] = useState<PaymentDeliveryMode>(paymentMode(params.get('mode')));
	const [description, setDescription] = useState(params.get('desc') ?? '');
	const [noteOpen, setNoteOpen] = useState(Boolean(params.get('desc')));
	const [modeOpen, setModeOpen] = useState(false);
	const [routes, setRoutes] = useState<PaymentRouteQuote[] | null>(null);
	const [manualPath, setManualPath] = useState<string | null>(null);
	const [routeError, setRouteError] = useState<string | null>(null);
	const [quoting, setQuoting] = useState(false);
	const [sending, setSending] = useState(false);
	const [largeArmed, setLargeArmed] = useState(false);
	const [scanning, setScanning] = useState(false);
	const [invoiceViaScan, setInvoiceViaScan] = useState(false);
	const quoteSeq = useRef(0);
	const submissionStarted = useRef(false);

	const meta = getTokenMeta(tokenId, useApp(s => s.tokenCatalog));
	const self = wallet.entityId;
	const checkout = fixedCheckout(invoice);

	const manualDescription = useRef(description);
	const invoiceSeq = useRef(0);
	const invoiceIdentity = jurisdictionRef(wallet.frame);
	// Pay can mount before the first view frame names this wallet's network. A network-bound invoice
	// has no verdict until then: refusing it early would call the payer's own network a different one.
	const networkKnown = Boolean(wallet.frame?.activeEntity);
	const [heldInvoice, setHeldInvoice] = useState<{ raw: string; viaScan: boolean } | null>(null);
	const invoiceJurisdictions = useCallback(async (): Promise<string[]> => [
		wallet.jurisdiction, invoiceIdentity,
		...nativeInvoiceJurisdictionKeys(invoiceIdentity, await loadStackJurisdictions(resolveSiteBase())),
	], [wallet.jurisdiction, invoiceIdentity]);
	const clearInvoice = useCallback(() => {
		++invoiceSeq.current;
		setHeldInvoice(null);
		setInvoice(null);
		setInvoiceViaScan(false);
		setDescription(manualDescription.current);
		setNoteOpen(Boolean(manualDescription.current));
		setInvoiceError(null);
	}, []);

	useEffect(() => { ++invoiceSeq.current; }, [wallet.entityId, wallet.jurisdiction, invoiceIdentity]);

	const applyInvoice = useCallback(async (raw: string, viaScan = false): Promise<boolean> => {
		const seq = ++invoiceSeq.current;
		try {
			const parsed = parseXlnInvoice(raw);
			if (parsed.jurisdictionId && !networkKnown) {
				setHeldInvoice({ raw, viaScan });
				return true;
			}
			const accepted = parsed.jurisdictionId ? await invoiceJurisdictions() : [];
			if (seq !== invoiceSeq.current) return false;
			assertInvoiceJurisdiction(parsed, accepted);
			const note = invoiceNote(parsed);
			if (fixedCheckout(parsed)) {
				if (parseAmount(parsed.amount, getTokenMeta(parsed.tokenId).decimals) <= 0n) {
					throw new Error('Invalid invoice amount.');
				}
				setDeliveryMode('instant');
				setModeOpen(false);
			}
			setManualPath(null);
			setHeldInvoice(null);
			setInvoice(parsed);
			setInvoiceViaScan(viaScan);
			setInvoiceError(null);
			if (parsed.targetEntityId) {
				setToText(parsed.targetEntityId);
				setPickedEntityId(parsed.targetEntityId);
				setHandleResolution(null);
			} else if (parsed.targetHandle) {
				setToText(parsed.targetHandle);
				setPickedEntityId(null);
			}
			if (parsed.tokenId) setTokenId(parsed.tokenId);
			setAmountText(parsed.amount);
			setDescription(note.description);
			setNoteOpen(Boolean(note.description) || note.locked);
			return true;
		} catch (error) {
			if (seq !== invoiceSeq.current) return false;
			clearInvoice();
			setPickedEntityId(null);
			setHandleResolution(null);
			setToText(raw);
			setInvoiceError(error instanceof Error ? error.message : String(error));
			return false;
		}
	}, [clearInvoice, invoiceJurisdictions, networkKnown]);

	useEffect(() => {
		if (heldInvoice && networkKnown) void applyInvoice(heldInvoice.raw, heldInvoice.viaScan);
	}, [heldInvoice, networkKnown, applyInvoice]);

	const onScan = useCallback((value: string) => {
		setScanning(false);
		const url = URL.canParse(value) ? new URL(value) : null;
		if (url?.hash.startsWith('#xln-login?')) {
			if (url.origin !== window.location.origin) {
				toast('This sign-in code belongs to a different wallet site.', 'danger');
				return;
			}
			// The normal Bridge consent screen validates the request. Never open a scanned URL.
			navigate({ pathname: location.pathname, search: location.search, hash: url.hash },
				{ replace: true, state: location.state });
			return;
		}
		void applyInvoice(value, true).then(applied => {
			if (!applied) toast('This QR code is not an XLN payment link.', 'danger');
		});
	}, [applyInvoice, location, navigate, toast]);

	// Deep link: /#pay/<invoice> lands here with the full href in navigation state.
	useEffect(() => {
		const state = location.state as { invoice?: string } | null;
		if (state?.invoice) void applyInvoice(state.invoice);
	}, [location.state, applyInvoice]);

	const known = useMemo(
		() =>
			wallet.summaries
				// Hubs on another chain carry the same labels; a direct payment stays inside our own jurisdiction.
				.filter(summary => !summary.jurisdiction?.name || !wallet.jurisdiction || summary.jurisdiction.name === wallet.jurisdiction)
				.map(summary => ({
					entityId: summary.entityId.toLowerCase(),
					label: summary.label || '',
					isHub: summary.isHub === true,
				}))
				.filter(entry => entry.entityId && entry.entityId !== self),
		[wallet.summaries, wallet.jurisdiction, self],
	);
	const recents = useMemo(() => wallet.accounts.filter(account => !account.disputed).slice(0, 4), [wallet.accounts]);

	const trimmedTo = toText.trim();
	const query = trimmedTo.toLowerCase();
	const typedHandle = !pickedEntityId && !query.startsWith('0x') && !looksLikeInvoice(trimmedTo)
		? normalizeXlnHandle(trimmedTo)
		: null;
	const activeHandle = invoice?.targetHandle ?? typedHandle;
	useEffect(() => {
		if (!activeHandle) {
			setHandleResolution(null);
			return;
		}
		let cancelled = false;
		void resolveXlnHandle(activeHandle, known).then(result => {
			if (!cancelled) setHandleResolution(result);
		});
		return () => {
			cancelled = true;
		};
	}, [activeHandle, known]);

	const { target, ambiguous } = resolvePayRecipient(toText, pickedEntityId, known, handleResolution);
	const descriptionLocked = invoice !== null && invoiceNote(invoice).locked;
	const validTarget = Boolean(target);
	const suggestions = useMemo(() => {
		if (validTarget) return [];
		if (!query) return known;
		const clean = query.startsWith('@') ? query.slice(1) : query;
		return known.filter(entry => entry.label.toLowerCase().includes(clean) || entry.entityId.includes(query));
	}, [known, query, validTarget]);

	// Said only once nothing can match any more: a typed prefix still has suggestions, a name may still be looked up.
	const lookedUp = !activeHandle || handleResolution?.handle === activeHandle;
	const unknownName = !validTarget && !ambiguous && lookedUp && !invoiceError && suggestions.length === 0
		? invoice?.targetHandle ?? trimmedTo
		: '';

	const parsedAmount = signableAmount(amountText, meta);

	// PaymentPanel semantics: the largest single-account capacity, since one route uses one first hop.
	const capacity = useMemo(() => new Map(wallet.accounts
		.filter(account => !account.disputed)
		.map(account => [account.counterpartyId, account.tokens.find(token => token.tokenId === tokenId)?.derived.outCapacity ?? 0n] as const)),
		[wallet.accounts, tokenId]);
	const payMax = [...capacity.values()].reduce((max, value) => value > max ? value : max, 0n);
	const capacityVersion = [...capacity].join('|');

	useEffect(() => {
		setManualPath(null);
	}, [self, target, tokenId, parsedAmount, deliveryMode]);

	useEffect(() => {
		// Invalidate an in-flight quote even when the new draft cannot be quoted.
		const seq = ++quoteSeq.current;
		setRoutes(null);
		setRouteError(null);
		setQuoting(false);
		if (!self || !validTarget || !parsedAmount) return;
		setQuoting(true);
		let timer: ReturnType<typeof setTimeout>;
		let retryDelayMs = QUOTE_RETRY_MS;
		let discoveringInvoice = Boolean(invoice);
		const attempt = (initial = false): void => {
			if (!initial && (document.hidden || submissionStarted.current)) {
				timer = setTimeout(attempt, QUOTE_RETRY_MS);
				return;
			}
			quotePaymentRoutes({ sourceEntityId: self, targetEntityId: target, tokenId, amount: parsedAmount })
				.then(found => {
					if (seq !== quoteSeq.current) return;
					setRouteError(null);
					setRoutes(found);
					discoveringInvoice = false;
					setQuoting(false);
					retryDelayMs = QUOTE_RETRY_MS;
					if (invoice) timer = setTimeout(attempt, INVOICE_REFRESH_MS);
				})
				.catch((error: unknown) => {
					if (seq !== quoteSeq.current) return;
					setRoutes(null);
					// The graph search names raw entity ids; the person needs the reason, not the ids.
					const notFound = (error as { code?: unknown }).code === 'E_NOT_FOUND';
					// A new payee's profile can arrive before the hub advertises the other side of the route.
					// Retry only the quote, with bounded backoff. Never repeat a payment.
					const retry = error as { retryable?: unknown; retryAfterMs?: unknown };
					const syncing = discoveringInvoice && notFound && retryDelayMs <= 4_000;
					if (retry.retryable === true || syncing) {
						setQuoting(true);
						setRouteError(retryDelayMs <= 4_000 ? null : 'Still waiting for the network to find a route.');
					} else {
						setRouteError(
							notFound
								? 'No route can carry this amount right now, fees included. Try a smaller amount or top up.'
								: error instanceof Error ? error.message : String(error),
						);
						setQuoting(false);
						if (!notFound) return;
					}
					// No event says a route became ready: gossip is pulled, and an Account the payee opened is
					// routable only once the payee's signed profile names it, after this wallet already shows
					// its capacity. So a draft without a route keeps asking and is never left with a stale refusal.
					const hintMs = typeof retry.retryAfterMs === 'number' && retry.retryAfterMs > 0 ? retry.retryAfterMs : 0;
					timer = setTimeout(attempt, Math.max(retryDelayMs, hintMs));
					retryDelayMs = Math.min(retryDelayMs * 2, QUOTE_RETRY_MAX_MS);
				});
		};
		timer = setTimeout(() => attempt(true), invoice ? 0 : 80);
		return () => {
			clearTimeout(timer);
			quoteSeq.current += 1;
		};
	}, [self, target, validTarget, parsedAmount, tokenId, capacityVersion, invoice]);

	const eligible = useMemo(() => routes ? eligibleRoutes(routes, deliveryMode) : [], [routes, deliveryMode]);
	const timings = useRouteTimings(eligible, deliveryMode === 'instant' ? invoiceIdentity : '', tokenId);
	const usable = useMemo(() => invoiceRoutes(eligible, capacity, timings), [eligible, capacity, timings]);
	const { selected, manualUnavailable } = routeSelection(usable, manualPath);
	// Keep an indicative debit for top-up if every route lacks capacity.
	const chosen = selected ?? usable[0] ?? eligible[0] ?? null;
	const chosenPath = chosen && routeKey(chosen);
	const timing = selected && timings.get(routeKey(selected));
	const modeError = routeModeError(chosen, deliveryMode);
	const firstHop = chosen?.path[1] ?? null;
	const hopAccount = firstHop ? (wallet.accounts.find(account => account.counterpartyId === firstHop) ?? null) : null;
	const hopToken = hopAccount?.tokens.find(token => token.tokenId === tokenId) ?? null;
	const enoughCapacity = Boolean(chosen && firstHop && (capacity.get(firstHop) ?? 0n) >= chosen.senderAmount);
	const isLargePay = Boolean(chosen && usdOf(tokenId, chosen.senderAmount) >= 1000);
	const canPay = commandReady && validTarget && Boolean(wallet.signerId) && !sending && !quoting
		&& enoughCapacity && !modeError && !manualUnavailable && Boolean(chosen && parsedAmount && chosen.recipientAmount === parsedAmount);

	useEffect(() => {
		setLargeArmed(false);
	}, [target, tokenId, amountText, chosenPath, chosen?.senderAmount, deliveryMode, description]);

	const send = async (): Promise<void> => {
		if (submissionStarted.current || !self || !wallet.signerId || !canPay || !chosen) return;
		// React's disabled state is not a synchronous admission guard. Hold this
		// form's intent through successful navigation so a double click pays once.
		submissionStarted.current = true;
		setSending(true);
		try {
			// The active wallet may have changed since this invoice was applied.
			if (invoice) {
				const seq = invoiceSeq.current;
				assertInvoiceJurisdiction(invoice, invoice.jurisdictionId ? await invoiceJurisdictions() : []);
				if (seq !== invoiceSeq.current) throw new Error('Payment form changed; review the invoice again.');
			}
			await submitPayment({
				entityId: self,
				signerId: wallet.signerId,
				network: invoiceIdentity,
				targetEntityId: target,
				tokenId,
				deliveryMode,
				description: invoice && descriptionLocked ? invoiceNote(invoice).description : description,
				route: chosen,
			});
			toast(`Payment submitted: ${formatMoney(chosen.recipientAmount, meta.decimals)} ${meta.symbol} to ${displayEntityName(wallet.names, target)}`);
			navigate('/', { replace: Boolean(invoice) });
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
			submissionStarted.current = false;
			setSending(false);
		}
	};

	// Cents are enough to decide; the fee row and the receipt keep the exact debit.
	const payLabel = chosen && parsedAmount ? `Pay ${formatMoney(chosen.senderAmount, meta.decimals)} ${meta.symbol}` : 'Pay';
	const nameOf = (id: string): string => (id === self ? 'You' : displayEntityName(wallet.names, id));

	return (
		<div className="screen fade-in">
			<PageHead
				title="Pay"
				parent={HOME}
				actions={
					<button type="button" className="btn quiet sm" onClick={() => setScanning(true)} data-testid="pay-scan">
						<Icon name="scan" size={18} />
						Scan QR
					</button>
				}
			/>

			<div className="two-col pay">
				<div className="stack">
					<div className="field">
						<div className="field-head">
							<span>To</span>
							{validTarget ? (
								<span className="st-settled" style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }} data-testid="pay-resolved-badge">
									<Icon name="check" size={12} />
									{activeHandle && handleResolution?.verified ? 'Verified handle' : 'Ready'}
								</span>
							) : !lookedUp ? (
								<span className="st-pending">Looking for {activeHandle}…</span>
							) : null}
						</div>
						<div className="picker">
							<input
								className="input"
								readOnly={checkout}
								hidden={checkout}
								style={{
									fontFamily: query.startsWith('0x') || query.startsWith('@') || looksLikeInvoice(query) ? 'var(--font-mono)' : 'var(--font-ui)',
									fontSize: 15,
								}}
								placeholder="Name, payment link or ID"
								value={toText}
								spellCheck={false}
								data-testid="pay-to"
								onChange={event => {
									const value = event.target.value;
									setToText(value);
									setPickedEntityId(null);
									setHandleResolution(null);
									clearInvoice();
									setInvoiceError(null);
									if (looksLikeInvoice(value)) void applyInvoice(value);
								}}
								onFocus={() => setToFocused(true)}
								onBlur={() => setToFocused(false)}
							/>
							{toFocused && suggestions.length > 0 && (
								<div className="picker-menu" data-testid="pay-recipient-options">
									{suggestions.map(entry => (
										<button
											key={entry.entityId}
											type="button"
											className="picker-option"
											data-testid={`pay-suggestion-${entry.label || entry.entityId}`}
											onMouseDown={event => {
												event.preventDefault();
												setToText(entry.label || entry.entityId);
												setPickedEntityId(entry.entityId);
												setHandleResolution(null);
												clearInvoice();
												setToFocused(false);
											}}
										>
											<span className="t">
												{entry.label || 'Entity'}
												{entry.isHub ? <span className="chip hub">hub</span> : null}
											</span>
											<span className="hash">{shortId(entry.entityId, 10, 6)}</span>
										</button>
									))}
								</div>
							)}
						</div>
						{ambiguous ? (
							<span role="alert" style={{ color: 'var(--dispute)', fontSize: 12.5 }} data-testid="pay-recipient-ambiguous">
								{activeHandle
									? `Multiple profiles claim ${activeHandle}. Pick a recipient by entity ID.`
									: 'Several entities share this name. Pick a recipient by entity ID.'}
							</span>
						) : null}
						{unknownName ? (
							<span role="status" style={{ color: 'var(--dispute)', fontSize: 13 }} data-testid="pay-handle-unresolved">
								No wallet found for “{unknownName}”. Ask for their payment link or ID.
							</span>
						) : null}
						{validTarget ? (() => {
							const stampLabel = (handleResolution?.verified ? activeHandle : wallet.names.get(target)) || activeHandle || displayEntityName(wallet.names, target);
							const stampInitial = stampLabel.replace(/^@/, '').slice(0, 1).toUpperCase() || '?';
							return (
								<div className="recipient-stamp fade-in" data-testid="pay-recipient-stamp">
									<span className="recipient-stamp-seal" aria-hidden="true">{stampInitial}</span>
									<div className="recipient-stamp-body">
										<div className="recipient-stamp-head">
											<span className="recipient-stamp-name">{stampLabel}</span>
											{handleResolution?.verified ? (
												<span className="recipient-stamp-verified">
													<Icon name="check" size={11} />
													Verified
												</span>
											) : null}
										</div>
										<span className="recipient-stamp-addr" title={target} data-testid="pay-resolved-entity">{target}</span>
									</div>
									<button
										type="button"
										className="recipient-stamp-clear"
										aria-label="Clear recipient"
										onClick={() => {
											setToText('');
											setPickedEntityId(null);
											setHandleResolution(null);
											clearInvoice();
											setInvoiceError(null);
											setLargeArmed(false);
										}}
									>
										<Icon name="close" size={14} />
									</button>
								</div>
							);
						})() : null}
						{invoice && validTarget ? (
							<div className="pay-qr-banner fade-in" data-testid="pay-invoice-banner">
								<span className="pay-qr-tag">
									<Icon name="qr" size={13} />
									{checkout && / · inv_[0-9a-f]{32}$/.test(invoice.description)
										? 'Invoice · ' + invoice.description.split(' · inv_')[0]
										: invoiceViaScan ? 'QR invoice checkout' : 'Invoice checkout'}
								</span>
								<span className="pay-qr-meta">
									{parsedAmount ? `${formatExactMoney(parsedAmount, meta.decimals)} ${meta.symbol}` : checkout ? 'Checking asset' : 'Custom amount'}
									{' · '}
									{chosen ? `Fee: ${feeText(tokenId, chosen.totalFee)}` : 'Waiting for a route'}
								</span>
								{!invoice.recipientUserId && <span className="note">{WALLET_PAYMENT_HINT}</span>}
							</div>
						) : null}
						{invoice?.recurringInterval ? (
							<div className="note" style={{ marginTop: 4, display: 'inline-flex', alignItems: 'center', gap: 6 }} data-testid="pay-recurring-preview">
								<span className="chip">Every {invoice.recurringInterval}</span>
								<span>Recurring schedule requested (signs one payment now)</span>
							</div>
						) : null}
						{invoiceError ? <span role="alert" style={{ color: 'var(--dispute)', fontSize: 13 }}>{invoiceError}</span> : null}
					</div>

					{recents.length > 0 && !validTarget && (
						<div className="chips">
							{recents.map(account => (
								<button type="button" onClick={() => {
									setToText(account.label);
									setPickedEntityId(account.counterpartyId);
									setHandleResolution(null);
									clearInvoice();
								}} key={account.counterpartyId} data-testid={`pay-recent-${account.label}`}>
									{account.label}
									{account.isHub ? <span className="chip hub">hub</span> : null}
								</button>
							))}
						</div>
					)}

					<div className="field">
						<div className="field-head">
							<span>Amount</span>
							{!checkout && <button type="button" className="btn quiet num" style={{ fontSize: 12 }} disabled={payMax <= 0n} onClick={() => setAmountText(amountInputText(payMax, meta.decimals))}>
								Up to {formatLimit(payMax, meta.decimals)} instantly
							</button>}
						</div>
						<div className="field-row">
							<input className="input big" readOnly={checkout} placeholder="0.00" inputMode="decimal" value={amountText} onChange={event => setAmountText(event.target.value)} data-testid="pay-amount" />
							{checkout ? <span className="pill"><TokenIcon tokenId={tokenId} />{meta.symbol}</span> : <TokenPicker
								tokenId={tokenId}
								onChange={id => {
									setTokenId(id);
									setSelectedTokenId(id);
								}}
							/>}
						</div>
						{!checkout && parsedAmount && hopAccount && hopToken ? (
							<div style={{ marginTop: 6 }}>
								<div className="dcap" style={{ margin: '6px 0 5px' }}>
									<span>Account with {hopAccount.label}</span>
									<span>{formatMoney(hopToken.signed, meta.decimals)}</span>
								</div>
								<DeltaBar derived={hopToken.derived} tokenId={tokenId} />
								<DeltaCaption derived={hopToken.derived} format={value => formatLimit(value, meta.decimals)} />
							</div>
						) : null}
					</div>

					{(!meta.verified || (checkout && !parsedAmount)) && (
						<p className="note" role="status">
							{meta.verified ? 'The invoice amount is invalid for this asset.' : `Waiting for the ${checkout ? 'invoice ' : ''}asset on this network.`}
						</p>
					)}
					{amountText.trim().startsWith('-') && (
						<p role="alert" style={{ color: 'var(--dispute)', fontSize: 13 }}>
							Enter a positive amount.
						</p>
					)}
					{quoting && !routeError && (
						<p className="faint" style={{ fontSize: 12 }}>
							Quoting routes…
						</p>
					)}
					{routeError && validTarget && parsedAmount && <p style={{ color: 'var(--dispute)', fontSize: 13 }}>{routeError}</p>}
					{routes && routes.length > 0 && eligible.length === 0 && (
						<div className="card tight" style={{ borderColor: 'var(--dispute)' }}>
							<p style={{ color: 'var(--dispute)', fontSize: 13, margin: '0 0 8px' }}>No route matches this delivery mode.</p>
							<div className="mode-grid fade-in" role="radiogroup" aria-label="Delivery">
								{DELIVERY_OPTIONS.map(option => (
									<button
										key={option.value}
										type="button"
										role="radio"
										aria-checked={deliveryMode === option.value}
										className={`mode-card${deliveryMode === option.value ? ' active' : ''}`}
										onClick={() => setDeliveryMode(option.value)}
									>
										<span>{option.label}{option.recommended ? <span className="chip" style={{ marginLeft: 6 }}>Default</span> : null}</span>
										<span className="d">{option.description}</span>
									</button>
								))}
							</div>
						</div>
					)}

					{chosen && (
						<div className="card tight" data-testid="pay-quote" data-route-path={chosen.path.join(',')}
							data-latency-ms={timing?.ms ?? ''} data-latency-samples={timing?.samples ?? 0} data-sender-amount={chosen.senderAmount.toString()} data-recipient-amount={chosen.recipientAmount.toString()} data-fee-amount={chosen.totalFee.toString()}>
							{hopToken ? (
								<p className="note mobile-only" style={{ margin: '0 0 8px' }}>
									{hopToken.signed >= chosen.senderAmount
										? 'Covered by your existing balance'
										: hopToken.signed > 0n
											? 'Uses balance + credit line'
											: 'Uses your credit line · increases what you owe'}
								</p>
							) : null}
							<div className="kv mobile-only">
								<span className="k">Route</span>
								<span className="hops">
									{chosen.path.map((hop, index) => (
										<span key={`${hop}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
											{index > 0 ? <Icon name="arrow" size={12} /> : null}
											<span className={`hop${hop === self ? ' me' : ''}`}>{nameOf(hop)}</span>
										</span>
									))}
								</span>
							</div>
							<div className="kv">
								<span className="k">Fee</span>
								<span className={`v ${chosen.totalFee === 0n ? 'st-settled' : 'num'}`} title={`${amountInputText(chosen.totalFee, meta.decimals)} ${meta.symbol}`}>
									{feeText(tokenId, chosen.totalFee)}
								</span>
							</div>
							{!checkout && <div className="kv">
								<span className="k">Delivery</span>
								<span className="v">
									{DELIVERY_OPTIONS.find(option => option.value === deliveryMode)?.label}
									<button type="button" className="btn quiet" style={{ marginLeft: 8 }} onClick={() => setModeOpen(value => !value)}>
										Change
									</button>
								</span>
							</div>}
							{!checkout && modeOpen && (
								<div className="mode-grid fade-in" role="radiogroup" aria-label="Delivery" style={{ padding: '6px 0 10px' }}>
									{DELIVERY_OPTIONS.map(option => (
										<button
											key={option.value}
											type="button"
											role="radio"
											aria-checked={deliveryMode === option.value}
											className={`mode-card${deliveryMode === option.value ? ' active' : ''}`}
											onClick={() => setDeliveryMode(option.value)}
										>
											<span>
												{option.label}
												{option.recommended ? (
													<span className="chip" style={{ marginLeft: 6 }}>
														Default
													</span>
												) : null}
											</span>
											<span className="d">{option.description}</span>
										</button>
									))}
								</div>
							)}
							<PaymentRoutes
								routes={usable}
								timings={timings}
								selected={selected}
								manual={Boolean(manualPath)}
								manualUnavailable={manualUnavailable}
								onSelect={setManualPath}
								decimals={meta.decimals}
								self={self}
								nameOf={nameOf}
								instant={deliveryMode === 'instant'}
								sending={sending}
							/>
						</div>
					)}
					{modeError && <p style={{ color: 'var(--dispute)', fontSize: 12.5 }}>{modeError}</p>}
					{validTarget && parsedAmount && !quoting && !enoughCapacity ? (
						<PaymentTopUp
							key={`${self}:${target}:${tokenId}`}
							wallet={wallet}
							draft={{
								entityId: self,
								to: target,
								amount: amountInputText(parsedAmount, meta.decimals),
								tokenId,
								description,
								deliveryMode,
							}}
							requiredAmount={chosen?.senderAmount ?? parsedAmount}
							routeAccount={hopAccount}
						/>
					) : null}

					{!checkout && <button type="button" className="btn quiet" style={{ alignSelf: 'flex-start' }} onClick={() => setNoteOpen(value => !value)}>
						{noteOpen ? 'Note' : 'Add a note'} <Icon name={noteOpen ? 'chevronDown' : 'chevronRight'} size={13} />
					</button>}
					{checkout ? (
						<label className="field">
							<span className="caps">Payment reference</span>
							<textarea className="input" rows={3} style={{ height: 'auto', resize: 'none', overflowWrap: 'anywhere' }}
								readOnly disabled value={description} data-testid="pay-note" />
						</label>
					) : noteOpen && (
						<div className="field fade-in">
							<input className="input" value={description} disabled={descriptionLocked} onChange={event => {
								manualDescription.current = event.target.value;
								setDescription(event.target.value);
							}} placeholder="What is this for?" data-testid="pay-note" />
						</div>
					)}

					{isLargePay && chosen && parsedAmount ? (
						<HoldConfirmButton
							key={`${chosenPath}:${chosen.senderAmount}:${description}`}
							holdMs={900}
							className="btn primary"
							testId="pay-submit"
							disabled={!canPay}
							holdingLabel={`Holding · ${payLabel}`}
							onHoldComplete={() => void send()}
							onQuickClick={() => {
								if (largeArmed) {
									void send();
									return;
								}
								setLargeArmed(true);
							}}
						>
							<Icon name="pay" size={15} />
							{sending
								? 'Sending…'
								: largeArmed
									? 'Confirm large payment · click again or hold 1s'
									: `Hold 1s · ${payLabel}`}
						</HoldConfirmButton>
					) : (
						<button
							type="button"
							className="btn primary"
							data-testid="pay-submit"
							disabled={!canPay}
							onClick={() => void send()}
						>
							<Icon name="pay" size={15} />
							{sending ? 'Sending…' : payLabel}
						</button>
					)}
				</div>

				<div className="aside desktop-only">
					{chosen ? (
						<div className="card">
							<h3 className="caps">Route</h3>
							<div className="tl">
								{chosen.path.map((hop, index) => {
									// pathfinding puts the forwarding fee on the edge leaving the node that charges it.
									const fee = chosen.hops[index]?.fee ?? 0n;
									return (
										<div key={`${hop}-${index}`} className="ev done">
											<div className="t">
												{nameOf(hop)}
												{wallet.hubs.has(hop) ? <span className="chip hub">hub</span> : null}
											</div>
											<div className="s">
												{index === 0
													? wallet.jurisdiction || 'sender'
													: index === chosen.path.length - 1
														? shortId(hop, 10, 6)
														: `forwards the payment · fee ${feeText(tokenId, fee)}`}
											</div>
										</div>
									);
								})}
							</div>
						</div>
					) : null}
					{hopAccount && hopToken && chosen ? <BeforeAfter account={hopAccount} tokenId={tokenId} senderAmount={chosen.senderAmount} /> : null}
				</div>
			</div>

			{scanning && <ScanSheet onClose={() => setScanning(false)} onDecode={onScan} />}
		</div>
	);
}

/**
 * The account with the first hop before and after this payment. "After" is the
 * canonical deriveDelta over the same delta with Δ moved by the sender debit, so
 * the user sees which components the payment consumes.
 */
function BeforeAfter({ account, tokenId, senderAmount }: { account: AccountView; tokenId: number; senderAmount: bigint }) {
	const xln = peekXLN();
	const token = account.tokens.find(entry => entry.tokenId === tokenId);
	if (!xln || !token) return null;
	const meta = getTokenMeta(tokenId);
	const money = (value: bigint): string => formatMoney(value, meta.decimals);
	const shifted = { ...token.delta, offdelta: token.delta.offdelta + (account.isLeft ? -senderAmount : senderAmount) };
	let after;
	try {
		after = xln.deriveDelta(shifted, account.isLeft);
	} catch {
		return null;
	}
	const signedAfter = accountNetBalance(after);
	const collateralUsed = token.derived.outCollateral - after.outCollateral;
	const creditUsed = token.derived.outOwnCredit - after.outOwnCredit;
	const debtNetted = token.derived.outPeerCredit - after.outPeerCredit;
	const parts = [
		debtNetted > 0n ? `${money(debtNetted)} nets what ${account.label} owes you` : '',
		collateralUsed > 0n ? `${money(collateralUsed)} is covered by collateral` : '',
		creditUsed > 0n ? `${money(creditUsed)} goes on your credit line of ${money(token.derived.ownCreditLimit)}` : '',
	].filter(Boolean);
	return (
		<div className="card">
			<h3 className="caps">Your account with {account.label}</h3>
			<div className="kv" style={{ paddingTop: 0 }}>
				<span className="k">Before</span>
				<span className="v num">
					{money(token.signed)}{' '}
					<span className="muted" style={{ fontWeight: 400 }}>
						{token.signed >= 0n ? 'owes you' : 'you owe'}
					</span>
				</span>
			</div>
			<DeltaBar derived={token.derived} tokenId={tokenId} />
			<DeltaCaption derived={token.derived} format={value => formatLimit(value, meta.decimals)} />
			<div className="kv" style={{ marginTop: 14 }}>
				<span className="k">After</span>
				<span className="v num">
					{money(signedAfter)}{' '}
					<span className="muted" style={{ fontWeight: 400 }}>
						{signedAfter >= 0n ? 'owes you' : 'you owe'}
					</span>
				</span>
			</div>
			<DeltaBar derived={after} tokenId={tokenId} />
			<DeltaCaption derived={after} format={value => formatLimit(value, meta.decimals)} />
			{parts.length > 0 ? (
				<p className="note" style={{ marginTop: 14 }}>
					{parts.join('. ')}. Nothing moves in the Jurisdiction.
				</p>
			) : null}
		</div>
	);
}
