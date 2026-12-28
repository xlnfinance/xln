import { useEffect, useMemo, useState } from 'react';
import { useStore } from 'zustand';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { useQrCode } from '../components/use-qr-code';
import {
	buildWalletPayHref,
	buildXlnInvoiceDeepLink,
	buildXlnInvoiceUri,
	parseXlnInvoice,
	readInvoiceAmount,
} from '$lib/utils/xlnInvoice';
import { createRequestedPayment, REQUESTED_PAYMENT, sameRequest } from '../runtime/financial/requested-payment';
import { getAdapter } from '../runtime/adapter';
import { HOME, PageHead } from '../components/PageHead';
import { CopyId } from '../components/CopyId';
import { Icon } from '../components/Icons';
import { accountChoices, tokenChoices } from '../components/choices';
import { Picker } from '../components/Picker';
import { ReceiveCapacity } from '../components/ReceiveCapacity';
import { useAnswer } from '../runtime/open-forms';
import { useApp } from '../runtime/store';
import { formatLimit, formatMoney } from '../runtime/format';
import { useReceipts } from '../runtime/financial/receipt-state';
import { jurisdictionRef } from '../runtime/financial/swap';
import { useStartToken, getTokenMeta, knownTokenIds } from '../runtime/token-meta';
import { useWallet } from '../runtime/views';
import { getDesktopBridge } from '../runtime/desktop';
import { getExtension } from '../runtime/extension';
import { DESKTOP_WALLET_PAYMENT_HINT, EXTENSION_PAYMENT_HINT, WALLET_PAYMENT_HINT } from './invoice-checkout';
import { useI18n } from '../i18n/useI18n';

type Meta = ReturnType<typeof getTokenMeta>;

async function copy(text: string, label: string): Promise<boolean> {
	const { toast } = useApp.getState();
	try {
		await navigator.clipboard.writeText(text);
		toast(`${label} copied`);
		return true;
	} catch {
		toast(`Could not copy ${label.toLowerCase()}`, 'danger');
		return false;
	}
}

/** The one payment this screen asked for, taken from the committed receipt, never from a balance change. */
function PaidNotice({ meta, incoming }: { meta: Meta; incoming: PaymentTerminalEvent }) {
	const receivedTokenId = Number(incoming.data['tokenId']);
	const receivedMeta = Number.isInteger(receivedTokenId) && receivedTokenId > 0
		? getTokenMeta(receivedTokenId)
		: meta;
	return (
		<div className="receive-paid fade-in" role="status" data-testid="receive-paid">
			<Icon name="check" size={18} />
			<b className="num">Paid {formatMoney(BigInt(String(incoming.data['amount'])), receivedMeta.decimals)} {receivedMeta.symbol}</b>
			<button type="button" className="btn quiet" onClick={() => useReceipts.getState().open(incoming)} data-testid="receive-receipt">
				View receipt
			</button>
		</div>
	);
}

/**
 * The link and its QR code carry the Entity ID, so they work for a payer who has
 * never seen this wallet. The wallet name is only a label beside them.
 */
export function Receive() {
	const { t } = useI18n();
	const entityId = useApp(s => s.activeEntityId) ?? '';
	const setTokenId = useApp(s => s.setSelectedTokenId);
	const wallet = useWallet(entityId || null);
	const [request] = useAnswer(REQUESTED_PAYMENT, createRequestedPayment);
	const { invoice, incoming } = useStore(request);
	const runtimeId = getAdapter()?.runtimeId ?? '';
	const startToken = useStartToken(wallet);
	const tokenId = invoice?.entityId === entityId && invoice.runtimeId === runtimeId ? invoice.tokenId : startToken;
	const [amountText, setAmountText] = useAnswer('receive.amountText', '');
	const [description, setDescription] = useAnswer('receive.description', '');
	const [accountId, setAccountId] = useAnswer('receive.accountId', '');
	const [copyRefused, setCopyRefused] = useState(false);
	const meta = getTokenMeta(tokenId, useApp(s => s.tokenCatalog));
	const jurisdictionId = jurisdictionRef(wallet.frame);
	const intent = useMemo(
		() => ({ targetEntityId: entityId, tokenId, amount: amountText.trim(), description: description.trim(), jurisdictionId }),
		[entityId, tokenId, amountText, description, jurisdictionId],
	);
	const { amount, error } = readInvoiceAmount(amountText, meta.verified ? meta.decimals : undefined);
	const link = amount === null ? null : buildWalletPayHref(intent, new URL(import.meta.env.BASE_URL, window.location.href).href);
	const qr = useQrCode(link);
	const accounts = wallet.accounts.filter(account => !account.disputed);
	const hub = accounts.find(account => account.counterpartyId === accountId) ?? accounts[0];
	const roomFor = (id: number, account = hub): bigint => account?.tokens.find(token => token.tokenId === id)?.derived.inCapacity ?? 0n;
	const receivable = roomFor(tokenId);
	const tokens = tokenChoices(knownTokenIds(), undefined, (id, { decimals, verified }) => verified ? { fact: `up to ${formatLimit(roomFor(id), decimals)}` } : {});

	const terms = useMemo(() => entityId && runtimeId && meta.verified && amount !== null ? {
		runtimeId, entityId, tokenId, amount, description: parseXlnInvoice(buildXlnInvoiceUri(intent)).description,
	} : undefined, [runtimeId, entityId, tokenId, amount, meta.verified, intent]);
	const current = sameRequest(invoice, terms);
	useEffect(() => {
		// Switching Entities temporarily clears the token catalog while the previous request can already settle.
		if (current || !runtimeId || !meta.verified) return;
		request.setState({ invoice: terms && { ...terms, fromHeight: wallet.frameHeight + 1 }, incoming: undefined });
	}, [current, request, runtimeId, meta.verified, terms, wallet.frameHeight]);

	const shareLink = async (): Promise<void> => {
		if (!link) return;
		setCopyRefused(!await copy(link, 'Payment link'));
	};

	return (
		<div className="screen fade-in">
			<PageHead title={t('receive.title')} parent={HOME} />
			<div className="two-col">
				<div className="card" data-testid="receive-payment-link-card">
					<div className="field-row">
						<input className="input big" placeholder="Any amount" aria-label="Amount to receive" aria-invalid={Boolean(error)} inputMode="decimal" value={amountText}
							onChange={event => setAmountText(event.target.value)} data-testid="receive-amount" />
						<Picker compact label="Token" choices={tokens} value={tokenId} onChange={id => {
							if (id === tokenId) return;
							request.setState({}, true);
							setTokenId(id);
						}} testId="receive-token" />
					</div>
					<p className="receive-payee" data-testid="receive-payee">
						Pays <b>{wallet.name || 'this wallet'}</b> <CopyId value={entityId} label="Entity ID" head={6} tail={4} />
					</p>
					{error ? <p role="alert" className="issue">{error}</p> : current && incoming && <PaidNotice meta={meta} incoming={incoming} />}
					<div className="qr receive-qr">{qr ? <img src={qr} alt="Invoice QR" /> : null}</div>
					<button type="button" className="btn primary" style={{ width: '100%' }} disabled={!link} onClick={() => void shareLink()} data-testid="receive-copy-link" data-href={link}>
						<Icon name="link" size={14} /> Copy payment link
					</button>
					{copyRefused && link ? (
						<input className="input mono" readOnly aria-label="Payment link, copy it by hand" value={link} onFocus={event => event.currentTarget.select()} data-testid="receive-link-text" />
					) : null}
					<p className="note" style={{ marginTop: 12 }}>
						Ask the payer to scan this QR code or open the link. {getExtension() ? EXTENSION_PAYMENT_HINT : getDesktopBridge() ? DESKTOP_WALLET_PAYMENT_HINT : WALLET_PAYMENT_HINT}
					</p>
				</div>

				<div className="aside">
					{hub && amount !== null && amount > 0n ? <ReceiveCapacity account={hub.doc.state}
						ownerEntityId={wallet.entityId} signerId={wallet.signerId} counterpartyEntityId={hub.counterpartyId}
						accountLabel={hub.label} jurisdiction={wallet.jurisdiction} tokenId={tokenId} requiredAmount={amount}
						disabled={hub.disputed} /> : null}
					<label className="field">
						<span className="field-label">Note · optional</span>
						<input className="input" value={description} onChange={event => setDescription(event.target.value)} placeholder="What is this for?" data-testid="receive-note" />
					</label>
					{accounts.length > 1 ? <div className="field">
						<span className="field-label">Receive through</span>
						<Picker
							label="Receive through"
							testId="receive-account"
							choices={accountChoices(accounts, account => ({ fact: `up to ${formatLimit(roomFor(tokenId, account), meta.decimals)} ${meta.symbol}` }))}
							value={hub?.counterpartyId ?? null}
							onChange={setAccountId}
						/>
					</div> : null}
					<p className="note">
						{hub
							? `You can receive up to ${formatLimit(receivable, meta.decimals)} ${meta.symbol} through ${hub.label} right now.`
							: 'Open an account with a hub on Home before anyone can pay you.'}
					</p>
					{link && <details>
						<summary className="note" style={{ cursor: 'pointer' }}>Other ways to share</summary>
						<div className="receive-more">
							<button type="button" className="btn quiet" onClick={() => void copy(buildXlnInvoiceUri(intent), 'Payment text')} title="The same request as plain text, for a wallet that has no browser">Copy as text</button>
							<button type="button" className="btn quiet" onClick={() => void copy(buildXlnInvoiceDeepLink(intent), 'App link')} title="Opens the installed xln app directly">Copy app link</button>
							<button type="button" className="btn quiet" onClick={() => window.print()} data-testid="receive-print">Print / PDF</button>
						</div>
					</details>}
					<div className="card">
						<h3 className="caps">Entity ID</h3>
						<div className="id-box" style={{ marginTop: 8 }}>
							<CopyId value={entityId} label="Entity ID" full />
							<Icon name="copy" size={14} />
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
