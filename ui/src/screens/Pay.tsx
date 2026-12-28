import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolvePayRecipient, invoiceNote, assertInvoiceJurisdiction, needsHub } from './pay-intent';
import { OpenInExtension } from '../components/OpenInExtension';
import { fixedCheckout, invoiceRoutes, routeKey, routeSelection, WALLET_PAYMENT_HINT } from './invoice-checkout';
import { PaymentRoutes, useRouteTimings } from './PaymentRoutes';
import { normalizeXlnHandle, resolveXlnHandle, type HandleResolution } from '../runtime/handles';
import { HOME, PageHead } from '../components/PageHead';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { PaymentDeliveryMode } from '@xln/core/node/api/public/runtime-module';
import { parseXlnInvoice, readInvoiceAmount, type ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { DemoVpn } from '../components/DemoVpn';
import { offersTestMoney } from '../runtime/financial/test-money';
import { PaymentServices, hasPaymentServices } from '../components/PaymentServices';
import { getAdapter, getEmbeddedEnv } from '../runtime/adapter';
import '../styles/pay.css';
import { Icon } from '../components/Icons';
import { HoldConfirmButton } from '../components/HoldConfirmButton';
import { ScanSheet } from '../components/ScanSheet';
import { tokenChoices } from '../components/choices';
import { EntityMark } from '../components/Marks';
import { Picker } from '../components/Picker';
import { PaymentTopUp } from '../components/PaymentTopUp';
import { OpenAccountSheet } from '../components/home/OpenAccountSheet';
import { loadStackJurisdictions } from '../runtime/hosted';
import { resolveSiteBase } from '../runtime/http';
import { nativeInvoiceJurisdictionKeys } from '../native/payment-request';
import { jurisdictionRef } from '../runtime/financial/swap';
import { paymentMode } from '../runtime/financial/payment-funding';
import { feeText, usdOf } from '../runtime/financial/prices';
import { useAnswer, useSending } from '../runtime/open-forms';
import { useApp } from '../runtime/store';
import { useI18n } from '../i18n/useI18n';
import { DELIVERY_OPTIONS, eligibleRoutes, quotePaymentRoutes, routeModeError, submitPayment, type PaymentRouteQuote } from '../runtime/financial/payments';
import { amountInputText, formatExactMoney, formatLimit, parseAmount, shortId, signableAmount } from '../runtime/format';
import { useStartToken, getTokenMeta, knownTokenIds } from '../runtime/token-meta';
import { LIMITS } from '@xln/core/config/constants';
import { displayEntityName, useWallet } from '../runtime/views';
import { onWalletNetwork } from '../runtime/wallet-network';
import { Loading } from '../components/Loading';
import { Identicon } from '../components/Identicon';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/runtime-adapter/types';
import { recentPayees } from '../runtime/financial/recent-payees';
import { walletMovements } from '../runtime/financial/movement-projection';
import { useAdapterRead } from '../runtime/hooks';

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
  const { t } = useI18n();
	const navigate = useNavigate();
	const location = useLocation();
	const [params] = useSearchParams();
	const entityId = useApp(s => s.activeEntityId);
	const setSelectedTokenId = useApp(s => s.setSelectedTokenId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);
	const selectedTokenId = useStartToken(wallet);

	const [toText, setToText] = useAnswer('pay.toText', params.get('to')?.toLowerCase() ?? '');
	const [pickedEntityId, setPickedEntityId] = useAnswer<string | null>('pay.pickedEntityId', null);
	const [toFocused, setToFocused] = useState(false);
	const [invoice, setInvoice] = useAnswer<ParsedXlnInvoice | null>('pay.invoice', null);
	const [invoiceError, setInvoiceError] = useState<string | null>(null);
	const [handleResolution, setHandleResolution] = useState<HandleResolution | null>(null);
	const [amountText, setAmountText] = useAnswer('pay.amountText', params.get('amount') ?? '');
	// Only what the person or the link named is kept; else it follows the network, which may still be loading.
	const [namedTokenId, setTokenId] = useAnswer<number | null>('pay.tokenId', Number(params.get('token')) || null);
	const tokenId = namedTokenId ?? selectedTokenId;
	const [deliveryMode, setDeliveryMode] = useAnswer<PaymentDeliveryMode>('pay.deliveryMode', paymentMode(params.get('mode')));
	const [description, setDescription] = useAnswer('pay.description', params.get('desc') ?? '');
	const discovery = useApp(s => s.routeDiscovery);
	const setDiscovery = useApp(s => s.setRouteDiscovery);
	const local = discovery === 'local';
	const embedded = getAdapter()?.mode === 'embedded';
	const [refreshing, setRefreshing] = useState(false);
	const [revision, setRevision] = useState(0);
	const [quote, setQuote] = useState<{ key: string; routes: PaymentRouteQuote[] } | null>(null);
	const [fundingAccount, setFundingAccount] = useState('');
	const [manualPath, setManualPath] = useState<string | null>(null);
	const [routeError, setRouteError] = useState<string | null>(null);
	const [quoting, setQuoting] = useState(false);
	const [sending, setSending] = useState(false);
	useSending(sending);
	const [largeArmed, setLargeArmed] = useState(false);
	const [vpn, setVpn] = useState(false);
	const [scanning, setScanning] = useState(false);
	const [choosingHub, setChoosingHub] = useState(false);
	const [invoiceViaScan, setInvoiceViaScan] = useAnswer('pay.invoiceViaScan', false);
	const quoteSeq = useRef(0);
	const submissionStarted = useRef(false);
	/** The amount came from the "First hop up to" button, so the route fee has to fit into it. */
	const wholeBalance = useRef(false);

	const meta = getTokenMeta(tokenId, useApp(s => s.tokenCatalog));
	const self = wallet.entityId;
	const checkout = fixedCheckout(invoice);

	const manualDescription = useRef(invoice ? '' : description);
	const invoiceSeq = useRef(0);
	const invoiceIdentity = jurisdictionRef(wallet.frame);
	// Pay can mount before the first view frame names this wallet's network. A network-bound invoice
	// has no verdict until then: refusing it early would call the payer's own network a different one.
	const networkKnown = Boolean(wallet.frame?.activeEntity);
	const [heldInvoice, setHeldInvoice] = useAnswer<{ raw: string; viaScan: boolean } | null>('pay.heldInvoice', null);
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
					throw new Error('The amount in this payment link is not valid.');
				}
				setDeliveryMode('instant');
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
			wholeBalance.current = false;
			setAmountText(parsed.amount);
			setDescription(note.description);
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
			if (!applied) toast('This QR code is not an xln payment link.', 'danger');
		});
	}, [applyInvoice, location, navigate, toast]);

	// Deep link: /#pay/<invoice> lands here with the full href in navigation state.
	// Apply at most once per location.key and clear history state after consuming (ui-3-02, ui-2-002).
	const appliedLocationKeyRef = useRef<string | null>(null);
	const catalogForDraft = useApp(s => s.tokenCatalog);
	useEffect(() => {
		let cancelled = false;
		if (appliedLocationKeyRef.current === location.key) return;
		const state = location.state as { invoice?: string; draft?: Readonly<Record<string, unknown>> } | null;
		if (state?.invoice) {
			const key = location.key;
			void applyInvoice(state.invoice).then(() => {
				if (cancelled) return;
				appliedLocationKeyRef.current = key;
				navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null });
			});
			return () => {
				cancelled = true;
			};
		}
		if (state?.draft) {
			const rawTokenId = state.draft['tokenId'];
			const rawTokenSymbol = state.draft['symbol'] ?? state.draft['tokenSymbol'] ?? state.draft['token'];
			const hasTokenHint = rawTokenId !== undefined || (typeof rawTokenSymbol === 'string' && rawTokenSymbol.trim().length > 0);
			// Wait for the token catalog before consuming a draft that names a token.
			if (hasTokenHint && catalogForDraft.length === 0) return;

			appliedLocationKeyRef.current = location.key;
			clearInvoice();
			setPickedEntityId(null);
			setHandleResolution(null);
			wholeBalance.current = false;
			const to = state.draft['to'] ?? state.draft['recipient'] ?? state.draft['counterpartyId'];
			setToText(typeof to === 'string' && to.trim() ? to.trim() : '');
			const memo = state.draft['memo'] ?? state.draft['note'];
			const memoText = typeof memo === 'string' && memo.trim() ? memo.trim() : '';
			manualDescription.current = memoText;
			setDescription(memoText);

			// Resolve draft token from catalog array strictly so 100 USDC never lands in an unrelated token.
			let matchedTokenId: number | null = null;
			const byId = typeof rawTokenId === 'number' && Number.isSafeInteger(rawTokenId) && rawTokenId > 0
				? catalogForDraft.find(entry => entry.tokenId === rawTokenId)
				: undefined;
			const needle = typeof rawTokenSymbol === 'string' && rawTokenSymbol.trim()
				? rawTokenSymbol.trim().toLowerCase()
				: null;
			if (byId && (!needle || byId.symbol.toLowerCase() === needle)) {
				matchedTokenId = byId.tokenId;
			} else if (rawTokenId === undefined && needle) {
				const matches = catalogForDraft.filter(entry => entry.symbol.toLowerCase() === needle);
				if (matches.length === 1) matchedTokenId = matches[0]!.tokenId;
			}
			if (matchedTokenId !== null) setTokenId(matchedTokenId);
			const rawAmount = state.draft['amount'];
			if (matchedTokenId !== null && typeof rawAmount === 'string' && rawAmount.trim()) {
				setAmountText(rawAmount.trim());
			} else {
				setAmountText('');
			}
			navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null });
		}
		return () => {
			cancelled = true;
		};
	}, [location.key, location.pathname, location.search, location.hash, location.state, applyInvoice, clearInvoice, navigate, catalogForDraft]);

	const known = useMemo(
		() =>
			wallet.summaries
				// Hubs on another chain carry the same labels; a direct payment stays inside our own jurisdiction.
				.filter(summary => onWalletNetwork(summary, wallet))
				.map(summary => ({
					entityId: summary.entityId.toLowerCase(),
					label: summary.label || '',
					isHub: summary.isHub === true,
				}))
				.filter(entry => entry.entityId && entry.entityId !== self),
		[wallet.summaries, wallet.jurisdiction, self],
	);
	const sentQuery = useMemo(() => ({ entityId: wallet.entityId, types: ['payment', 'htlc'], limit: 100, scanLimit: 1000 }), [wallet.entityId]);
	const sent = useAdapterRead<RuntimeAdapterActivityPage>(wallet.entityId ? 'activity' : null, sentQuery);
	const recents = useMemo(() => recentPayees(walletMovements(sent.data?.events ?? [], wallet.entityId, wallet.accounts.map(account => account.counterpartyId))),
		[sent.data, wallet.entityId, wallet.accounts]);

	const trimmedTo = toText.trim();
	const query = trimmedTo.toLowerCase();
	const typedHandle = !pickedEntityId && !query.startsWith('0x') && !looksLikeInvoice(trimmedTo)
		? normalizeXlnHandle(trimmedTo)
		: null;
	const activeHandle = invoice?.targetHandle ?? typedHandle;
	useEffect(() => {
		if (!activeHandle || local) {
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
	}, [activeHandle, known, local]);

	const openingHub = useApp(s => s.openingFirstHub.includes(self));
	const { target, ambiguous } = resolvePayRecipient(toText, pickedEntityId, known, local ? null : handleResolution);
	// One page of a long list proves nothing about the other pages.
	const hubMissing = networkKnown && wallet.accountsPage?.nextCursor == null && needsHub(wallet.accounts, target);
	const descriptionLocked = invoice !== null && invoiceNote(invoice).locked;
	const validTarget = Boolean(target);
	const selfPayment = Boolean(target && target.toLowerCase() === self.toLowerCase());
	const suggestions = useMemo(() => {
		if (validTarget) return [];
		if (!query) return known;
		const clean = query.startsWith('@') ? query.slice(1) : query;
		return known.filter(entry => entry.label.toLowerCase().includes(clean) || entry.entityId.includes(query));
	}, [known, query, validTarget]);

	// Said only once nothing can match any more: a typed prefix still has suggestions, a name may still be looked up.
	const lookedUp = local || !activeHandle || handleResolution?.handle === activeHandle;
	const unknownName = !validTarget && !ambiguous && lookedUp && !invoiceError && suggestions.length === 0
		? invoice?.targetHandle ?? trimmedTo
		: '';

	const parsedAmount = signableAmount(amountText, meta);
	// The words of the Receive screen for an amount that cannot be paid; a fixed invoice has its own.
	const amountError = parsedAmount === null && meta.verified && !checkout
		? readInvoiceAmount(amountText, meta.decimals).error : null;

	// PaymentPanel semantics: the largest single-account capacity, since one route uses one first hop.
	const capacity = useMemo(() => new Map(wallet.accounts
		.filter(account => !account.disputed)
		.map(account => [account.counterpartyId, account.tokens.find(token => token.tokenId === tokenId)?.derived.outCapacity ?? 0n] as const)),
		[wallet.accounts, tokenId]);
	const [largestAccount, payMax] = [...capacity].reduce<readonly [string, bigint]>(
		(best, entry) => entry[1] > best[1] ? entry : best, ['', 0n]);
	const capacityVersion = [...capacity].join('|');
	const quoteKey = [self, target, tokenId, parsedAmount, discovery, invoiceIdentity, revision].join(':');
	const routes = quote?.key === quoteKey ? quote.routes : null;
	const refreshProfiles = async () => {
		if (!local || !embedded || refreshing) return;
		setRefreshing(true);
		try {
			if (await getEmbeddedEnv()?.infrastructure?.p2p?.refreshProfileDirectory()) {
				setRevision(value => value + 1);
				toast('Profiles refreshed');
			} else toast('Could not refresh profiles. Using the saved list.', 'danger');
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
		} finally {
			setRefreshing(false);
		}
	};

	useEffect(() => {
		setFundingAccount('');
	}, [self, target, tokenId, invoiceIdentity]);

	useEffect(() => {
		setManualPath(null);
	}, [self, target, tokenId, parsedAmount, deliveryMode, discovery, invoiceIdentity]);

	useEffect(() => {
		// Invalidate an in-flight quote even when the new draft cannot be quoted.
		const seq = ++quoteSeq.current;
		setQuote(null);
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
			// The whole balance and a fee on top never fit. A search from this Account skips its limit and names the fee.
			const fitFee = wholeBalance.current && parsedAmount === payMax;
			quotePaymentRoutes({
				sourceEntityId: self, targetEntityId: target, tokenId, amount: parsedAmount, discovery,
				...(fitFee ? { fundingAccountId: largestAccount } : {}),
			})
				.then(found => {
					if (seq !== quoteSeq.current) return;
					const fee = fitFee ? found[0]?.totalFee ?? 0n : 0n;
					if (fee > 0n && fee < parsedAmount) {
						wholeBalance.current = false;
						setAmountText(amountInputText(parsedAmount - fee, meta.decimals));
						return;
					}
					setRouteError(null);
					setQuote({ key: quoteKey, routes: found });
					discoveringInvoice = false;
					setQuoting(false);
					retryDelayMs = QUOTE_RETRY_MS;
					if (invoice && !local) timer = setTimeout(attempt, INVOICE_REFRESH_MS);
				})
				.catch((error: unknown) => {
					if (seq !== quoteSeq.current) return;
					setQuote(null);
					// The graph search names raw entity ids; the person needs the reason, not the ids.
					const notFound = (error as { code?: unknown }).code === 'E_NOT_FOUND';
					if (local) {
						setQuoting(false);
						setRouteError(notFound ? 'No saved route for this amount. Refresh profiles or try a smaller amount.'
							: error instanceof Error ? error.message : String(error));
						return;
					}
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
	}, [self, target, validTarget, parsedAmount, tokenId, capacityVersion, invoice, discovery, local, quoteKey, largestAccount, payMax, meta.decimals]);

	const eligible = useMemo(() => routes ? eligibleRoutes(routes, deliveryMode) : [], [routes, deliveryMode]);
	const timings = useRouteTimings(eligible, deliveryMode === 'instant' ? invoiceIdentity : '', tokenId);
	const usable = useMemo(() => invoiceRoutes(eligible, capacity, timings), [eligible, capacity, timings]);
	const { selected, manualUnavailable } = routeSelection(usable, manualPath);
	// Keep an indicative debit for top-up if every route lacks capacity.
	const chosen = manualUnavailable ? null : selected ?? eligible[0] ?? null;
	const chosenPath = chosen && routeKey(chosen);
	const timing = selected && timings.get(routeKey(selected));
	// A sealed payment carries its note in the envelope, which counts bytes: one letter can take four of them.
	const noteError = (deliveryMode === 'instant' || deliveryMode === 'async')
		&& new TextEncoder().encode(description.trim()).byteLength > LIMITS.MAX_ENTITY_HTLC_NOTE_LENGTH
		? 'The note is too long for this delivery. Shorten it.' : null;
	const modeError = noteError ?? routeModeError(chosen, deliveryMode);
	const firstHop = chosen?.path[1] ?? null;
	const hopAccount = firstHop ? (wallet.accounts.find(account => account.counterpartyId === firstHop) ?? null) : null;
	const hopToken = hopAccount?.tokens.find(token => token.tokenId === tokenId) ?? null;
	const enoughCapacity = Boolean(chosen && firstHop && (capacity.get(firstHop) ?? 0n) >= chosen.senderAmount);
	const isLargePay = Boolean(chosen && usdOf(tokenId, chosen.senderAmount) >= 1000);
	const canPay = commandReady && validTarget && Boolean(wallet.signerId) && !sending && !quoting
		&& !refreshing && enoughCapacity && !modeError && !manualUnavailable && (!local || embedded)
		&& Boolean(selected && parsedAmount && selected.recipientAmount === parsedAmount
			&& selected.path[0] === self && selected.path.at(-1) === target);

	useEffect(() => {
		setLargeArmed(false);
	}, [target, tokenId, amountText, chosenPath, chosen?.senderAmount, deliveryMode, description, discovery]);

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
				if (seq !== invoiceSeq.current) throw new Error('The payment changed meanwhile. Look at it again.');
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
			toast(`Payment submitted: ${exact(chosen.recipientAmount)} to ${displayEntityName(wallet.names, target)}`, 'info', 'payment-submitted');
			navigate('/', { replace: Boolean(invoice) });
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
			submissionStarted.current = false;
			setSending(false);
		}
	};

	// Cents are enough to decide; the fee row and the receipt keep the exact debit.
	const exact = (value: bigint) => formatExactMoney(value, meta.decimals) + ' ' + meta.symbol;
	const payLabel = chosen && parsedAmount ? `Pay ${exact(chosen.senderAmount)}` : 'Pay';
	const testWallet = useApp(s => s.vaults.some(vault => vault.id === s.activeVaultId && vault.kind === 'test'));
	const testnet = offersTestMoney(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId);
	const demo = testWallet && testnet;
	const showServices = !query && !validTarget && !invoice && (demo || hasPaymentServices);
	const seeking = quoting && !amountError && validTarget && Boolean(parsedAmount) && !routeError;
	const refusal = manualUnavailable ? 'Your selected route is unavailable. Choose another route before paying.'
		: usable.length || seeking || amountError || !validTarget || !parsedAmount ? ''
		: routeError || (routes?.length && !eligible.length ? 'No route matches this delivery method. Choose another method.'
			: 'No route has enough available balance and credit for this payment.');
	const nameOf = (id: string): string => (id === self ? 'You' : displayEntityName(wallet.names, id));

	return (
		<div className="screen fade-in">
			<PageHead
				title={t('pay.title')}
				parent={HOME}
				actions={
					<button type="button" className="btn quiet sm" onClick={() => setScanning(true)} data-testid="pay-scan">
						<Icon name="scan" size={18} />
						Scan QR
					</button>
				}
			/>

			<div className="form-page">
				<div className="card form pay-form">
					<div className="field">
						<div className="field-head">
							<span>{t('pay.payTo')}</span>
							{validTarget ? (
								<span data-testid="pay-resolved-badge">
									{activeHandle && handleResolution?.verified ? 'Verified handle' : 'Ready'}
								</span>
							) : !lookedUp ? (
								<span>Looking for {activeHandle}…</span>
							) : null}
						</div>
						<div onBlur={event => {
							if (!event.currentTarget.contains(event.relatedTarget)) setToFocused(false);
						}} onKeyDown={event => {
							if (event.key === 'Escape') setToFocused(false);
						}}>
							<input
								className="input"
								readOnly={checkout}
								hidden={checkout}
								style={{
									fontFamily: query.startsWith('0x') || query.startsWith('@') || looksLikeInvoice(query) ? 'var(--font-mono)' : 'var(--font-ui)',
									fontSize: 16,
								}}
								aria-label={t('pay.payTo')}
								placeholder={local ? 'Choose a saved profile or enter an ID' : 'Name, payment link or ID'}
								value={toText}
								spellCheck={false}
								data-testid="pay-to"
								onChange={event => {
									setToFocused(true);
									const value = event.target.value;
									setToText(value);
									setPickedEntityId(null);
									setHandleResolution(null);
									clearInvoice();
									setInvoiceError(null);
									if (looksLikeInvoice(value)) void applyInvoice(value);
								}}
								onFocus={() => setToFocused(true)}
								onClick={() => setToFocused(true)}
							/>
							{!checkout && toFocused && (showServices || suggestions.length > 0) && (
								<div className="picker-menu" data-testid="pay-recipient-options">
									{showServices && <PaymentServices onDemoVpn={demo ? () => {
										setToFocused(false);
										setVpn(true);
									} : undefined} />}
									{showServices && suggestions.length > 0 && <div className="caps pay-subhead">People and hubs</div>}
									{suggestions.map(entry => (
										<button
											key={entry.entityId}
											type="button"
											className="picker-row"
											data-testid={`pay-suggestion-${entry.label || entry.entityId}`}
											onMouseDown={event => event.preventDefault()}
											onClick={() => {
												setToText(entry.label || entry.entityId);
												setPickedEntityId(entry.entityId);
												setHandleResolution(null);
												clearInvoice();
												setToFocused(false);
											}}
										>
											<EntityMark id={entry.entityId} hub={entry.isHub} />
											<span className="picker-text">
												<span className="picker-name">{entry.label || 'No name'}</span>
												<span className="picker-note">{shortId(entry.entityId, 10, 6)}</span>
											</span>
										</button>
									))}
								</div>
							)}
						</div>
						{ambiguous ? (
							<span role="alert" data-testid="pay-recipient-ambiguous">
								{activeHandle
									? `Multiple profiles claim ${activeHandle}. Pick a recipient by entity ID.`
									: 'Several entities share this name. Pick a recipient by entity ID.'}
							</span>
						) : null}
						{local && activeHandle && !validTarget ? (
							<span className="note" role="status">Local search cannot verify a handle. Choose a saved profile by ID or paste the recipient’s ID.</span>
						) : unknownName ? (
							<span role="status" data-testid="pay-handle-unresolved">
								No wallet found for “{unknownName}”. Ask for their payment link or ID.
							</span>
						) : null}
						{validTarget ? (() => {
							const stampLabel = (handleResolution?.verified ? activeHandle : wallet.names.get(target)) || activeHandle || displayEntityName(wallet.names, target);
							return (
								<div className="recipient-stamp" data-testid="pay-recipient-stamp">
									<Identicon id={target} />
									<div className="recipient-stamp-body">
										<span className="recipient-stamp-name">{stampLabel}</span>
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
							<div className="notice pay-qr-banner fade-in" data-testid="pay-invoice-banner">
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
								<OpenInExtension />
							</div>
						) : null}
						{invoice?.recurringInterval ? (
							<p className="note" data-testid="pay-recurring-preview">
								They ask for this every {invoice.recurringInterval}. You sign one payment now.
							</p>
						) : null}
						{invoiceError ? <span role="alert" className="note issue">{invoiceError}</span> : null}
					</div>

					{recents.length > 0 && !validTarget && (
						<div className="chips">
							{recents.map(id => {
								const label = displayEntityName(wallet.names, id);
								return (
								<button type="button" onClick={() => {
									setToText(label);
									setPickedEntityId(id);
									setHandleResolution(null);
									clearInvoice();
								}} key={id} data-testid={`pay-recent-${label}`}>
									<Identicon id={id} size="line" />
									{label}
									{wallet.hubs.has(id) ? <span className="chip hub">hub</span> : null}
								</button>
								);
							})}
						</div>
					)}

					<div className="field">
						<div className="field-head">
							<span>Amount</span>
							{!checkout && <button type="button" className="btn quiet num" disabled={payMax <= 0n} onClick={() => {
								wholeBalance.current = true;
								setAmountText(amountInputText(payMax, meta.decimals));
							}}>
								Up to {formatLimit(payMax, meta.decimals)}
							</button>}
						</div>
						<div className="field-row">
							<input className="input big" aria-label="Amount" aria-invalid={Boolean(amountError)} readOnly={checkout} placeholder="0.00" inputMode="decimal" value={amountText} onChange={event => {
								wholeBalance.current = false;
								setAmountText(event.target.value);
							}} data-testid="pay-amount" />
							<Picker compact label="Token" testId="pay-token" value={tokenId}
								choices={tokenChoices(checkout ? [tokenId] : knownTokenIds(), undefined, (id, { decimals, verified }) => verified
									? { fact: formatLimit(wallet.totals.find(total => total.tokenId === id)?.sendCapacity ?? 0n, decimals) } : {})}
								onChange={id => {
									setTokenId(id);
									setSelectedTokenId(id);
								}}
							/>
						</div>

					</div>

					{(!meta.verified || (checkout && !parsedAmount)) && (
						<p className="note" role="status">
							{meta.verified ? 'The invoice amount is invalid for this asset.' : `Waiting for the ${checkout ? 'invoice ' : ''}asset on this network.`}
						</p>
					)}
					{amountError && (
						<p role="alert" data-testid="pay-amount-error">
							{amountError}
						</p>
					)}
					{!checkout && (
						<fieldset className="pay-delivery">
							<legend>Delivery</legend>
							<div className="pay-methods">
								{DELIVERY_OPTIONS.map(option => {
									const active = deliveryMode === option.value;
									const available = !routes || eligibleRoutes(routes, option.value).length > 0;
									return (
										<label key={option.value} className="pay-method">
											<input type="radio" name="delivery" value={option.value} checked={active}
												disabled={sending || (!available && !active)} onChange={() => setDeliveryMode(option.value)} />
											<span><strong>{option.label}</strong>
												<small>{available ? option.description : 'No matching route'}</small>
											</span>
										</label>
									);
								})}
							</div>
						</fieldset>
					)}
					{deliveryMode === 'async' && (
						<p className="note" data-testid="pay-async-note">
							The recipient has 24 hours to collect. Then your wallet has to confirm within two minutes, so keep it open until the payment is complete. If it is closed, the hub closes your Account with it through the network. The rest of your money is safe and is paid out to you there.
						</p>
					)}
					{checkout ? (
						<label className="field">
							<span className="field-label">{t('pay.paymentReference')}</span>
							<textarea className="input" rows={3} style={{ height: 'auto', resize: 'none', overflowWrap: 'anywhere' }}
								readOnly disabled value={description} data-testid="pay-note" />
						</label>
					) : (
						<div className="field">
							<label className="field-label" htmlFor="pay-note">Note</label>
							<input id="pay-note" className="input" value={description} disabled={descriptionLocked} onChange={event => {
								manualDescription.current = event.target.value;
								setDescription(event.target.value);
							}} placeholder="What is this for?" data-testid="pay-note" />
						</div>
					)}
					{hubMissing ? (
						<p className="note" role="status">
							{openingHub ? 'Connecting your hub account…' : <>
								To pay other people you first need an account with a hub.{' '}
								<button type="button" className="btn sm" onClick={() => setChoosingHub(true)} data-testid="pay-choose-hub">
									Choose a hub
								</button>
							</>}
						</p>
					) : refusal && <p className="note" role="status">{refusal}</p>}
					{modeError && <p role="alert" className="note">{modeError}</p>}
					{validTarget && parsedAmount && !quoting && !enoughCapacity && !manualUnavailable && !(routes?.length && !eligible.length) ? (
						<PaymentTopUp
							wallet={wallet} selectedId={fundingAccount} setSelectedId={setFundingAccount}
							draft={{ entityId: self, to: target, amount: amountInputText(parsedAmount, meta.decimals), tokenId, description, deliveryMode }}
							requiredAmount={chosen?.senderAmount ?? parsedAmount} routeAccount={hopAccount}
						/>
					) : null}
					{isLargePay && chosen && parsedAmount ? (
						<HoldConfirmButton
							key={`${chosenPath}:${chosen.senderAmount}:${description}`}
							holdMs={900}
							className="btn primary pay-submit"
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
							className="btn primary pay-submit"
							data-testid="pay-submit"
							disabled={!canPay}
							onClick={() => void send()}
						>
							<Icon name="pay" size={15} />
							{sending ? 'Sending…' : payLabel}
						</button>
					)}
				</div>
				<div className="form-side">
					<section>
						<div className="sect"><h3>You pay</h3></div>
						<div className="card figures" {...(chosen ? {
							'data-testid': 'pay-quote', 'data-route-path': chosen.path.join(','),
							'data-latency-ms': timing?.ms ?? '', 'data-latency-samples': timing?.samples ?? 0,
							'data-sender-amount': chosen.senderAmount.toString(), 'data-recipient-amount': chosen.recipientAmount.toString(),
							'data-fee-amount': chosen.totalFee.toString(),
						} : {})}>
							<div><span>{validTarget ? nameOf(target) : 'Recipient'} gets</span><span>{chosen ? exact(chosen.recipientAmount) : '–'}</span></div>
							<div><span>Route fee</span><span>{chosen ? exact(chosen.totalFee) : '–'}</span></div>
							<div><span>You pay</span><span>{chosen ? exact(chosen.senderAmount) : '–'}</span></div>
							{chosen && deliveryMode === 'trusted' && <p className="note" data-testid="pay-trusted-hub">
								{nameOf(chosen.path[1] ?? target)} holds the money until the receiver is online. Its fee is {exact(chosen.totalFee)}.
							</p>}
							{chosen && hopToken && hopToken.signed < chosen.senderAmount && <p className="note">
								This payment uses your credit line with {nameOf(chosen.path[1] ?? target)}.
							</p>}
						</div>
					</section>
					<section>
						<div className="sect">
							<h3>Route</h3>
							<div className="pay-switch" role="group" aria-label="Route search">
								<button type="button" data-testid="pay-source-relay" disabled={sending} aria-pressed={!local} onClick={() => setDiscovery('relay')}>My relay</button>
								<button type="button" data-testid="pay-source-local" disabled={sending || !embedded} aria-pressed={local} onClick={() => setDiscovery('local')}>Local</button>
							</div>
						</div>
						<div className="card pay-routes">
							<PaymentRoutes testStack={testnet ? invoiceIdentity : ''} tokenId={tokenId} local={local} revision={revision}
								routes={usable} timings={timings} selected={selected} manual={Boolean(manualPath)}
								onSelect={setManualPath} decimals={meta.decimals}
								symbol={meta.symbol} nameOf={nameOf} instant={deliveryMode === 'instant'} sending={sending} />
							{!usable.length && (seeking ? <Loading rows={2} label="Finding routes…" /> : (
								<p className="note">{refusal ? 'No route yet.' : 'Enter a recipient and amount to compare routes.'}</p>
							))}
						</div>
						<p className="note">
							{selfPayment ? 'Payments to yourself use the profiles already known to your wallet.'
								: !embedded ? 'The wallet you are connected to does this search. A local search needs a wallet on this device.'
								: local ? 'Search saved profiles on this device. Refresh downloads a shared list. Sending uses the network.'
									: 'Your relay can see the recipient and amount while finding routes.'}
						</p>
						{local && embedded && <button className="btn quiet sm" type="button" data-testid="pay-refresh-profiles" onClick={refreshProfiles} disabled={sending || refreshing}>
							<Icon name="refresh" size={13} /> {refreshing ? 'Refreshing…' : 'Refresh profiles without a recipient'}
						</button>}
					</section>
				</div>
			</div>

			{demo && vpn && <DemoVpn onClose={() => setVpn(false)} />}
			{scanning && <ScanSheet onClose={() => setScanning(false)} onDecode={onScan} />}
			{choosingHub && <OpenAccountSheet wallet={wallet} onClose={() => setChoosingHub(false)} />}
		</div>
	);
}
