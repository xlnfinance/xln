import { useEffect, useRef, useState, type ReactNode } from 'react';
import { requestBatchSpeedUp } from '../runtime/financial/batch-fees';
import { requireAdapter } from '../runtime/adapter';
import { BatchFeeWarning } from './BatchFeeWarning';
import { awaitsOwnReveal, GasNoticeView } from './GasNotice';
import { Link } from 'react-router-dom';
import { GasChoice, gasFee, gasOfAll, gasPickIssue, type GasPick, type GasPrice } from './GasChoice';
import { useChainRead, useSubmission } from '../runtime/hooks';
import type { JBatch, JFeeQuote, JGasCheck, SentJBatch } from '@xln/core/node/api/public/runtime-module';
import { chargeable, FOUNDATION, mayChargeMove } from '@xln/core/jurisdiction/machine/batch/fee';
import { ordinaryCalls } from '@xln/core/jurisdiction/machine/batch/partition';
import { Icon } from './Icons';
import { useApp } from '../runtime/store';
import { sendEntityTxs } from '../runtime/tx';
import { formatExactMoney, formatFee, formatMoment } from '../runtime/format';
import { catalogForDepository, getTokenMeta, type TokenCatalogEntry } from '../runtime/token-meta';
import { buildPendingBatchState, canBroadcastPendingBatch, countBatchOps } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { accountSafety, formatDuration } from '../runtime/financial/sovereignty';
import { nativeGasAsset, reserveDebtNotice, reservePreview, reserveWarning } from '../runtime/financial/move';
import { displayEntityName, type WalletView } from '../runtime/views';
import { releaseFundingDrafts } from '../runtime/financial/funding-submission';
import { normalizeId } from '../runtime/financial/movement-projection';

/** One operation as a sentence that starts with what it does and to how much, and what a person must know about it. */
type Item = { key: string; act: string; how: string; notes: string[] };

/** A reserve-to-wallet recipient is an address left-padded to 32 bytes; the signer must see the address itself. */
const walletAddress = (value: unknown): string => {
	const hex = normalizeId(value);
	return hex.length === 66 && /^0x0{24}/.test(hex) ? `0x${hex.slice(26)}` : hex;
};

/** A signer or voter needs every digit, even when the catalog has not supplied the unit yet. */
function batchAmount(tokenId: number, amount: bigint, catalog?: readonly TokenCatalogEntry[]): string {
	const meta = getTokenMeta(tokenId, catalog);
	return meta.verified ? `${formatExactMoney(amount, meta.decimals)} ${meta.symbol}` : `${amount} base units of token #${tokenId}`;
}

/** Every queued operation, in the order in which the contract carries it out. */
export function batchItems(batch: JBatch, { entityId: self, names, accounts }: Pick<WalletView, 'entityId' | 'names' | 'accounts'>): Item[] {
	const money = (tokenId: number, amount: bigint) => batchAmount(tokenId, amount < 0n ? -amount : amount);
	const known = (id: unknown): boolean => names.has(normalizeId(id));
	// A shortened id can be imitated, so without a name the whole one is written.
	const who = (id: unknown): string => (known(id) ? displayEntityName(names, String(id)) : String(id || ''));
	const own = (id: unknown): boolean => !id || normalizeId(id) === self;
	/** What the last balance that both sides signed says about an account. */
	const balance = (id: unknown): string[] =>
		(accounts.find(account => account.counterpartyId === normalizeId(id))?.tokens ?? []).filter(token => token.signed !== 0n)
			.map(token => `${token.signed > 0n ? 'Your balance there' : 'You owe there'}: ${money(token.tokenId, token.signed)}`);
	const items: Item[] = [];
	const add = (key: string, act: string, how: string, ...notes: string[]): void => { items.push({ key, act, how, notes }); };
	(batch.externalTokenToReserve ?? []).forEach((op, index) => add(`e2r-${index}`,
		`Deposit ${money(op.internalTokenId, op.amount)}`, `from External on-chain into ${own(op.entity) ? 'your Reserve' : `the Reserve of ${who(op.entity)}`}`));
	(batch.reserveToReserve ?? []).forEach((op, index) => add(`r2r-${index}`,
		`Send ${money(op.tokenId, op.amount)}`, `from your Reserve to the Reserve of ${who(op.receivingEntity)}`, 'This cannot be undone.'));
	(batch.collateralToReserve ?? []).forEach((op, index) => add(`c2r-${index}`,
		`Take ${money(op.tokenId, op.amount)}`, `out of your Account with ${who(op.counterparty)} into your Reserve`));
	(batch.settlements ?? []).forEach((op, index) => {
		const isLeft = normalizeId(op.leftEntity) === self;
		const other = who(isLeft ? op.rightEntity : op.leftEntity);
		add(`settle-${index}`, 'Settle', `your Account with ${other}`,
			...op.diffs.flatMap(({ tokenId, leftDiff, rightDiff, collateralDiff, ondeltaDiff }) => {
				const [mine, theirs, share] = isLeft ? [leftDiff, rightDiff, ondeltaDiff] : [rightDiff, leftDiff, collateralDiff - ondeltaDiff];
				// Money that only changes its place leaves what a side owns as it was. The rest is a payment.
				const paid = mine + share;
				return ([
					[mine, `${money(tokenId, mine)} ${mine > 0n ? 'comes to' : 'leaves'} your Reserve`],
					[theirs, `${money(tokenId, theirs)} ${theirs > 0n ? 'goes to' : 'comes from'} the Reserve of ${other}`],
					[paid, `${paid > 0n ? `${other} pays you` : `You pay ${other}`} ${money(tokenId, paid)}`],
				] as const).filter(([amount]) => amount !== 0n).map(([, note]) => note);
			}),
			...(op.forgiveDebts ?? []).map(debt =>
				`${debt.leftIsDebtor === isLeft ? `${other} forgives your debt` : `You forgive the debt of ${other}`} in ${getTokenMeta(debt.tokenId).symbol}`));
	});
	(batch.disputeStarts ?? []).forEach((op, index) => {
		const account = accounts.find(entry => entry.counterpartyId === normalizeId(op.counterentity));
		add(`ds-${index}`, 'Start a dispute', `with ${who(op.counterentity)}`,
			`The Jurisdiction gets the last balance you both signed. ${who(op.counterentity)} has ${account ? formatDuration(accountSafety(account).answerSeconds) : 'time'} to answer. This Account closes for good.`,
			...balance(op.counterentity));
	});
	(batch.counterDisputes ?? []).forEach((op, index) => add(`cd-${index}`,
		'Answer the dispute', `with ${who(op.counterentity)} with the newer balance that you both signed`, ...balance(op.counterentity)));
	(batch.revealSecrets ?? []).forEach((_, index) => add(`rs-${index}`, 'Claim a locked payment', 'with its secret'));
	(batch.hashLadderRegistrations ?? []).forEach((_, index) => add(`hl-${index}`, 'Record how much of your swap', 'across Jurisdictions was filled'));
	(batch.disputeFinalizations ?? []).forEach((op, index) => add(`df-${index}`, 'End the dispute', `with ${who(op.counterentity)} and pay out`,
		'Collateral first, then the Reserve of the side that owes. The rest becomes a debt.', ...balance(op.counterentity)));
	(batch.reserveToCollateral ?? []).forEach((op, index) => {
		for (const pair of op.pairs ?? []) add(`r2c-${index}-${pair.entity}`, `Move ${money(op.tokenId, pair.amount)}`,
			`from your Reserve into ${own(op.receivingEntity) ? 'your Account' : `the Account of ${who(op.receivingEntity)}`} with ${who(pair.entity)}`,
			...(own(op.receivingEntity) ? ['You can pay with it once the Jurisdiction confirms.'] : ['This cannot be undone.']));
	});
	(batch.reserveToExternalToken ?? []).forEach((op, index) => add(`r2e-${index}`,
		`Withdraw ${money(op.tokenId, op.amount)}`, `from your Reserve to ${walletAddress(op.receivingEntity)}`, 'A withdrawal cannot be undone.'));
	return items;
}

/** The same operations as one sentence, for a proposal that a board votes on. */
export const batchWords = (...batch: Parameters<typeof batchItems>): string =>
	batchItems(...batch).map(({ act, how, notes }) => `${act} ${how}${notes.length > 0 ? ` (${notes.join(' ')})` : ''}`).join('; ');

const matchingQuote = (quote: JGasCheck['foundationFee'], entity: string, height: number | undefined) =>
	quote && quote.entityId === entity && quote.height === height ? quote : undefined;

export function currentFoundationFee(...args: Parameters<typeof matchingQuote>) {
	const quote = matchingQuote(...args);
	return quote ? quote.estimate : 'pending' as const;
}

export const currentReserveIssue = (...args: Parameters<typeof matchingQuote>) => matchingQuote(...args)?.reserveIssue;

/** A busy Entity can advance before every RPC completes. Stop waiting after one RPC budget.
 * A stale result never authorizes a price. The signer sees an explicit unconfirmed-fee action. */
function useFoundationQuote(
	quote: JGasCheck['foundationFee'], entity: string, height: number | undefined, error: string | null,
	activeKey: string | null,
) {
	const fee = !activeKey ? null : error ? 'unavailable' : currentFoundationFee(quote, entity, height);
	const pending = fee === 'pending';
	const [expired, setExpired] = useState('');
	useEffect(() => {
		setExpired('');
		if (!pending || !activeKey) return;
		const timer = setTimeout(() => setExpired(activeKey), 5_000);
		return () => clearTimeout(timer);
	}, [pending, activeKey]);
	return pending && expired === activeKey ? 'unavailable' as const : fee;
}

export function feeReserveWarning(
	fee: ReturnType<typeof currentFoundationFee>,
	localIssue?: ReturnType<typeof currentReserveIssue>,
): string | null {
	const price = fee && typeof fee === 'object' ? fee : null;
	const issue = localIssue ?? price?.blocked;
	if (issue === 'active-debt') return 'An unpaid debt blocks this transfer. Check all tokens and settle the remaining debts.';
	if (issue) return 'Check the reserve operations. This batch would revert.';
	return price?.insufficient ? 'Your available Reserve after these operations cannot cover the Foundation fee.' : null;
}

export function FoundationFee({ fee, catalog }: { fee: ReturnType<typeof currentFoundationFee>; catalog: readonly TokenCatalogEntry[] }) {
	if (!fee) return null;
	if (fee === 'pending') return <p role="status" className="note">Checking the Foundation fee…</p>;
	if (fee === 'unavailable') return <p role="status" className="note issue">The Foundation fee is unconfirmed. Your Reserve may be charged more.</p>;
	const money = (tokenId: number, amount: bigint) => batchAmount(tokenId, amount, catalog);
	return (
		<div className="note" data-testid="batch-foundation-fee">
			<p>Estimated Foundation fee from your Reserve · {fee.amount ? money(fee.tokenId, fee.amount) : '0'}</p>
			{fee.upcoming ? (
				<p role="status">For batches confirmed from {new Date(fee.upcoming.effectiveAtMs).toISOString().slice(0, 19).replace('T', ' ')} UTC, the estimated total is {fee.upcoming.amount ? money(fee.upcoming.tokenId, fee.upcoming.amount) : '0'}.</p>
			) : null}
			{fee.upcoming?.insufficient ? (
				<p role="alert" className="note issue">Your Reserve cannot cover the scheduled fee. If the batch confirms after the change, it may fail.</p>
			) : null}
			{fee.changes.map(({ tokenId, delta }) => (
				<p key={tokenId}>Net Reserve change including the fee · {delta > 0n ? '+' : ''}{money(tokenId, delta)}</p>
			))}
		</div>
	);
}

/** One side of the queue: what still waits for the signature, or what the network has. */
function BatchCard({ title, note, clear, batch, wallet, children }: { title: string; note: ReactNode; clear?: ReactNode; batch: JBatch; wallet: WalletView; children: ReactNode }) {
	return (
		<section className="card batch">
			<header>
				<div><h3>{title}</h3>{clear}</div>
				{note}
			</header>
			<ol>
				{batchItems(batch, wallet).map(item => (
					<li key={item.key}>
						<b>{item.act}</b> {item.how}
						{item.notes.map(line => <p key={line}>{line}</p>)}
					</li>
				))}
			</ol>
			{children}
		</section>
	);
}

/** Everything that a person can put into the J-batch. Each leads to its own form and comes back here. */
export function BatchStarts() {
	return (
		<div className="batch-starts">
			{([
				['/move', 'Move money', 'Between your Accounts, your Reserve and external on-chain'],
				['/move?from=reserve&to=external', 'Withdraw', 'From your Reserve to an external on-chain address'],
				['/move?from=reserve&to=reserve', 'Send from your Reserve', 'To the Reserve of somebody else'],
				['/sovereignty', 'Start a dispute', 'Get your money out of an Account without the other side'],
			] as const).map(([to, name, what]) => (
				<Link key={to} to={to}><b>{name}</b><span>{what}</span><Icon name="chevronRight" size={14} /></Link>
			))}
		</div>
	);
}

const hasDisputeSteps = (batch: JBatch): boolean =>
	[batch.disputeStarts, batch.counterDisputes, batch.disputeFinalizations, batch.revealSecrets, batch.hashLadderRegistrations].some(steps => steps.length > 0);

/** Why moves that the person has signed ask for a signature again. Null when none of them came back. */
export function withdrawnNote(withdrawn: SentJBatch | undefined, draft: JBatch, price: GasPrice | null, wallet: Parameters<typeof batchItems>[1]): string | null {
	if (!withdrawn?.feeOverrides || hasDisputeSteps(withdrawn.batch)) return null;
	const waiting = new Set(batchItems(draft, wallet).map(({ act, how }) => `${act} ${how}`));
	if (!batchItems(withdrawn.batch, wallet).some(({ act, how }) => waiting.has(`${act} ${how}`))) return null;
	const chosen = BigInt(withdrawn.feeOverrides.maxFeePerGasWei ?? 0);
	const dearer = chosen > 0n && price?.tip != null && (price.perUnit - price.tip) / 2n + price.tip > chosen;
	return `${dearer ? 'The Jurisdiction is dearer than the price that you chose, so nothing was carried out.' : 'The Jurisdiction did not carry this out at the price that you chose.'} `
		+ 'It waits here until you choose a new price and sign again. The first copy can still arrive if the price falls, and it never counts twice.';
}

type WalletBatches = NonNullable<NonNullable<WalletView['frame']>['activeEntity']>['core']['jBatchState'];

const operations = (count: number): string => `${count} ${count === 1 ? 'operation' : 'operations'}`;

type BatchCosts = {
	entityId: string;
	height: number | undefined;
	quote: JGasCheck['foundationFee'];
	price: GasPrice | null;
};

/** A short draft can be free without reading the rate for a separate signed call. */
function firstSignedFee(batch: JBatch, draft: JBatch, { entityId, height, quote }: BatchCosts) {
	const [first] = ordinaryCalls(batch);
	if (!first || entityId === FOUNDATION || !chargeable(first)) return null;
	const current = matchingQuote(quote, entityId, height);
	if (!current || current.estimate === 'unavailable') return 'unavailable' as const;
	if (current.unit) return current.unit;
	if (current.queue) return null;
	// The runtime reads the schedule only if another move could make this draft chargeable.
	return mayChargeMove(entityId, draft) ? null : 'unavailable' as const;
}

/** The signed queue can be the only remaining work between two automatic sends. */
export function walletBatchState(state: WalletBatches, costs?: BatchCosts) {
	const pending = buildPendingBatchState(state);
	const signed = state?.recoveryBatches?.filter(batch => countBatchOps(batch) > 0) ?? [];
	const mixed = pending.hasDraftBatch && signed.length > 0;
	const quoted = pending.hasDraftBatch && !pending.hasSentBatch ? costs?.price ?? null : null;
	// The payer flag describes only the next transaction. Later calls can use other keys.
	const price = mixed && quoted ? { ...quoted, later: [] } : quoted;
	const queuedFee = mixed && state && signed[0] && costs ? firstSignedFee(signed[0], state.batch, costs) : null;
	const coverage = mixed && !pending.hasSentBatch && costs
		? matchingQuote(costs.quote, costs.entityId, costs.height)?.queue : undefined;
	return { ...pending, signed, mixed, price, queuedFee, coverage, mode: pending.mode ?? (signed.length ? 'signed' as const : null) };
}

/** What the menu says about the J-batch on every screen. `failure` is the answer of the network to what was sent. */
export function batchMark(state: WalletBatches, failure: JGasCheck['failure'] | undefined): { text: string; acts: boolean } | null {
	const { mode, draftCount, sentCount } = walletBatchState(state);
	if (sentCount > 0 && (state?.sentBatch?.terminalFailure || failure?.final || failure?.refused)) return { text: 'refused', acts: true };
	if (draftCount > 0) return { text: `${draftCount} to sign`, acts: true };
	if (sentCount > 0) return { text: awaitsOwnReveal(failure ?? undefined) ? 'waiting' : 'sending', acts: false };
	return mode === 'signed' ? { text: 'signed', acts: false } : null;
}

/** What is true of a signed J-batch that waits here: without a transaction nothing of it has left this wallet. */
export const heldBatch = (signed: boolean, network: string): { title: string; note: string; act: string } => signed
	? { title: 'waiting', note: `An earlier copy may have reached ${network}, which has not confirmed it yet.`, act: 'Re-send' }
	: { title: 'waiting in this wallet', note: `It has not left this wallet, so ${network} does not have it yet.`, act: 'Try now' };

export type SpeedUpSnapshot = Readonly<{
	entityId: string;
	signerId: string;
	nonce: number | undefined;
	batchHash: string | undefined;
	quote: JFeeQuote;
	cost: string;
	message: string;
}>;

/** Exact match required so the person only authorizes the fee ceiling they saw. */
export const sameSpeedUpQuote = (left: JFeeQuote, right: JFeeQuote): boolean =>
	left.attemptId === right.attemptId &&
	left.transactionHash === right.transactionHash &&
	left.ceilingWei === right.ceilingWei &&
	left.suggestedMaxFeeWei === right.suggestedMaxFeeWei &&
	left.suggestedPriorityFeeWei === right.suggestedPriorityFeeWei;

export const isSpeedUpSnapshotCurrent = (
	snapshot: SpeedUpSnapshot | null,
	current: {
		entityId: string;
		signerId: string;
		nonce: number | undefined;
		batchHash: string | undefined;
		replaced: boolean;
		refused: boolean;
		quote: JFeeQuote | null | undefined;
		error: string | null;
	},
): snapshot is SpeedUpSnapshot =>
	snapshot !== null &&
	!current.replaced &&
	!current.refused &&
	!current.error &&
	current.quote != null &&
	snapshot.entityId === current.entityId &&
	snapshot.signerId === current.signerId &&
	snapshot.nonce === current.nonce &&
	Boolean(snapshot.batchHash) &&
	snapshot.batchHash === current.batchHash &&
	sameSpeedUpQuote(snapshot.quote, current.quote);

/** Ensures an async fee approval can never rebroadcast after a session, entity, or batch change. */
export function assertSpeedUpBatchStillCurrent(
	snapshot: SpeedUpSnapshot,
	live: { activeEntityId: string | null; sentBatch: Pick<SentJBatch, 'entityNonce' | 'batchHash' | 'terminalFailure'> | null | undefined },
): asserts snapshot is SpeedUpSnapshot & { batchHash: string } {
	if (
		normalizeId(live.activeEntityId) !== normalizeId(snapshot.entityId) ||
		!live.sentBatch ||
		live.sentBatch.terminalFailure ||
		live.sentBatch.entityNonce !== snapshot.nonce ||
		!snapshot.batchHash ||
		live.sentBatch.batchHash !== snapshot.batchHash
	) {
		throw new Error('The pending J-batch changed before speed-up could be sent. Review it again.');
	}
}

type Action = 'clear' | 'broadcast' | 'rebroadcast' | 'sign-again' | 'remove-sent';

/** The J-batch as the Entity holds it now, and the only place that signs it: the one on its way first, because the one that waits goes out after it. */
export function PendingBatch({ wallet }: { wallet: WalletView }) {
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const externalWallet = useApp(s => s.externalWallet);
	const tokenCatalog = useApp(s => s.tokenCatalog);
	const { busy, submit } = useSubmission<Action>();
	const [pick, setPick] = useState<GasPick>({ speed: 'normal', perUnit: '', tip: '' });
	const [speedUpPrompt, setSpeedUpPrompt] = useState<SpeedUpSnapshot | null>(null);
	const sentNonce = useRef<number | null>(null);
	const state = wallet.frame?.activeEntity?.core?.jBatchState;
	const gasRead = useChainRead<JGasCheck>('j-gas', wallet.entityId);
	const height = wallet.frame?.activeEntity?.core?.height;
	const pending = walletBatchState(state, {
		entityId: wallet.entityId, height, quote: gasRead.error ? undefined : gasRead.data?.foundationFee, price: gasRead.data?.price ?? null,
	});
	const { mode, draftCount, sentCount, signed, mixed, price, queuedFee, coverage } = pending;
	const clearBlocked = Boolean(state?.sentBatch) || (state?.recoveryBatches?.length ?? 0) > 0;
	// The network took another batch in place of this one, so it can never arrive. Only a person can tell whether that
	// batch did the same work, and until then everything else waits.
	const replaced = state?.sentBatch?.terminalFailure ? state.sentBatch : null;
	const feeRead = useChainRead<JFeeQuote>('j-fee', sentCount > 0 && !replaced ? wallet.entityId : null);
	const foundation = useFoundationQuote(
		gasRead.data?.foundationFee, wallet.entityId, height, gasRead.error,
		draftCount ? `${wallet.entityId}:draft:${draftCount}` : mode === 'signed' ? `${wallet.entityId}:signed:${signed.length}` : null,
	);
	const sentFee = useFoundationQuote(
		gasRead.data?.sentFoundationFee, wallet.entityId, height, gasRead.error,
		sentCount ? `${wallet.entityId}:sent:${state?.sentBatch?.batchHash}` : null,
	);
	// The network said no, for good or at every attempt, so only the person can go on: sign it again or take it away.
	const failure = gasRead.data?.failure;
	const refused = sentCount > 0 && Boolean(failure?.final || failure?.refused);
	/** Signing again sends whatever has a deadline first. */
	const isHeld = sentCount > 0 && awaitsOwnReveal(failure);
	const held = isHeld ? heldBatch(failure?.signed === true, wallet.jurisdiction || 'the Jurisdiction') : null;
	// Only the number of the last batch is remembered. Whether it was carried out is read from the Entity.
	const nonce = state?.sentBatch?.entityNonce;
	const batchHash = state?.sentBatch?.batchHash;
	const sentBatchRef = useRef<SentJBatch | undefined>(state?.sentBatch);
	sentBatchRef.current = state?.sentBatch;
	useEffect(() => {
		if (nonce !== undefined) sentNonce.current = nonce;
	}, [nonce]);
	const activeSpeedUp = isSpeedUpSnapshotCurrent(speedUpPrompt, {
		entityId: wallet.entityId,
		signerId: wallet.signerId,
		nonce,
		batchHash,
		replaced: Boolean(replaced),
		refused,
		quote: feeRead.data,
		error: feeRead.error,
	}) ? speedUpPrompt : null;
	useEffect(() => {
		if (speedUpPrompt && !activeSpeedUp) setSpeedUpPrompt(null);
	}, [speedUpPrompt, activeSpeedUp]);
	const clearScreenToasts = useApp(s => s.clearScreenToasts);
	const confirmedNow = nonce === undefined && sentNonce.current !== null && (state?.entityNonce ?? 0) >= sentNonce.current;
	useEffect(() => {
		if (confirmedNow) clearScreenToasts();
	}, [confirmedNow, clearScreenToasts]);
	const confirmed = confirmedNow ? (
		<div className="card" role="status" data-testid="batch-confirmed">
			<h3>Confirmed</h3>
			<p className="note">{wallet.jurisdiction || 'The Jurisdiction'} carried out your J-batch. <Link to="/activity">Open Activity</Link></p>
		</div>
	) : null;
	if (!mode || !state) return confirmed;
	const { batch: draft, sentBatch } = state;
	const jurisdiction = wallet.frame?.activeEntity?.core?.config?.jurisdiction;
	const chainId = jurisdiction?.chainId;
	const depository = jurisdiction?.depositoryAddress;
	const feeCatalog = catalogForDepository(externalWallet, tokenCatalog, depository, chainId);
	const coin = nativeGasAsset(chainId, depository);
	const speedUpCost = feeRead.data ? formatFee(BigInt(feeRead.data.ceilingFeeWei), coin) : '';
	// A previous send can have a different payer. Its cached estimate must not appear on a new signed call.
	const gasNow = mode === 'signed' && !matchingQuote(gasRead.data?.foundationFee, wallet.entityId, height) ? null : gasRead.data;
	const returnsToDraft = Boolean(sentBatch?.feeOverrides && !hasDisputeSteps(sentBatch.batch));
	// A slow price read must not hide a local debt on the batch being signed again.
	const retryPreview = sentBatch && !returnsToDraft && (replaced || refused || isHeld)
		? reservePreview(wallet, sentBatch.batch)
		: null;
	const sentWarning = retryPreview?.issue
		? reserveWarning(retryPreview)
		: feeReserveWarning(sentFee, currentReserveIssue(gasNow?.sentFoundationFee, wallet.entityId, height));
	const feeWarning = feeReserveWarning(foundation, currentReserveIssue(gasNow?.foundationFee, wallet.entityId, height));
	const warning = mode === 'draft' ? reserveWarning(reservePreview(wallet)) ?? feeWarning : feeWarning;
	const firstTransfer = [sentBatch?.batch, ...signed, draft].find(batch => batch?.reserveToReserve?.length)?.reserveToReserve[0];
	const debtNotice = !warning && !sentWarning && reserveDebtNotice(wallet, firstTransfer?.tokenId);
	const fee = price && gasFee(price, pick);
	const canSign = commandReady && foundation !== 'pending' && canBroadcastPendingBatch(pending, warning) && !(price && gasPickIssue(price, pick));
	const { counterDisputes = [], revealSecrets = [], hashLadderRegistrations = [] } = sentBatch?.batch ?? {};
	/** Core sends such work at once: later it counts no more. */
	const hurries = counterDisputes.length + revealSecrets.length + hashLadderRegistrations.length > 0;
	const holdsDispute = hasDisputeSteps(draft);
	const back = sentBatch ? null : withdrawnNote(state.supersededBatches?.at(-1), draft, price, wallet);

	const openSpeedUpPrompt = async (quote: JFeeQuote): Promise<void> => {
		const signerId = wallet.signerId;
		if (!signerId || replaced || refused || feeRead.error) return;
		try {
			await requestBatchSpeedUp({
				adapter: requireAdapter(),
				entityId: wallet.entityId,
				signerId,
				quote,
				cost: speedUpCost,
				confirm: message => {
					setSpeedUpPrompt({
						entityId: wallet.entityId,
						signerId,
						nonce,
						batchHash,
						quote,
						cost: speedUpCost,
						message,
					});
					return false;
				},
				rebroadcast: () => Promise.resolve(),
			});
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
		}
	};

	const run = async (action: Action, approvedSnapshot: SpeedUpSnapshot | null = null): Promise<void> => {
		const signerId = wallet.signerId;
		if (!signerId || (action === 'clear' && clearBlocked) || (action === 'broadcast' && !canSign)) return;
		if (action === 'rebroadcast' && feeRead.data && !approvedSnapshot) {
			await openSpeedUpPrompt(feeRead.data);
			return;
		}
		if (action === 'rebroadcast' && approvedSnapshot) {
			if (!isSpeedUpSnapshotCurrent(approvedSnapshot, {
				entityId: wallet.entityId,
				signerId,
				nonce,
				batchHash,
				replaced: Boolean(replaced),
				refused,
				quote: feeRead.data,
				error: feeRead.error,
			})) {
				setSpeedUpPrompt(null);
				toast('The fee quote changed. Review the new cost before signing.', 'danger');
				return;
			}
		}
		await submit(action, async () => {
			if (action === 'rebroadcast' && approvedSnapshot) {
				const capturedAdapter = requireAdapter();
				const sent = await requestBatchSpeedUp({
					adapter: capturedAdapter,
					entityId: approvedSnapshot.entityId,
					signerId: approvedSnapshot.signerId,
					quote: approvedSnapshot.quote,
					cost: approvedSnapshot.cost,
					confirm: () => true,
					rebroadcast: gasBumpBps => {
						assertSpeedUpBatchStillCurrent(approvedSnapshot, {
							activeEntityId: useApp.getState().activeEntityId,
							sentBatch: sentBatchRef.current,
						});
						const expectedBatchHash: string = approvedSnapshot.batchHash;
						return sendEntityTxs(
							approvedSnapshot.entityId,
							approvedSnapshot.signerId,
							[{ type: 'j_rebroadcast', data: { gasBumpBps, expectedBatchHash } }],
							{ expectedAdapter: capturedAdapter },
						);
					},
				});
				setSpeedUpPrompt(null);
				if (!sent) return;
			} else if (action === 'rebroadcast' && (replaced || refused || feeRead.error)) {
				return;
			} else await sendEntityTxs(wallet.entityId, signerId, [
				action === 'clear' ? { type: 'j_clear_batch', data: { reason: 'global-batch-bar-clear' } }
					: action === 'sign-again' || action === 'remove-sent'
						? { type: 'j_abort_sent_batch', data: { reason: action, requeueToCurrent: action === 'sign-again' } }
					: action === 'broadcast' ? { type: 'j_broadcast', data: fee ? { feeOverrides: { maxFeePerGasWei: String(fee.perUnit), maxPriorityFeePerGasWei: String(fee.tip) } } : {} } : { type: 'j_rebroadcast', data: batchHash ? { expectedBatchHash: batchHash } : {} },
			]);
			if (action === 'clear' || action === 'remove-sent' || action === 'sign-again') {
				setSpeedUpPrompt(null);
			}
			if (action === 'clear' || action === 'remove-sent') releaseFundingDrafts(wallet.entityId);

			toast(
				action === 'clear'
					? holdsDispute ? 'J-batch cleared. The steps of the dispute stay.' : 'J-batch cleared'
					: action === 'broadcast'
						? 'Sent. Waiting for the Jurisdiction to confirm.'
						: action === 'sign-again'
							? returnsToDraft ? 'Choose a price and sign it again' : 'Signed and sent again'
							: action === 'remove-sent'
								? 'J-batch removed'
								: 'Sent again with a higher fee',
			);
		});
	};

	const gas = replaced ? null : <GasNoticeView read={{ ...gasRead, data: gasNow && price && fee ? { ...gasNow, needed: gasOfAll(price) * fee.perUnit } : gasNow }} entityId={wallet.entityId} chainId={chainId} depository={depository} network={wallet.jurisdiction} paidBy="batch"
		{...(price && price.later.length > 0 ? { why: `That is for all ${1 + price.later.length} transactions, if the price stays.` } : {})} />;
	return (
		<div className="batches" data-testid="pending-batch" data-mode={mode}>
			{confirmed}
			{debtNotice ? (
				<p className="note" role="status" data-testid="batch-debt-estimate">{debtNotice} <Link to="/assets">Review debts in Assets</Link></p>
			) : null}
			{sentCount > 0 && sentBatch ? (
				<BatchCard batch={sentBatch.batch} wallet={wallet}
					title={replaced ? 'Another J-batch went out instead' : refused ? `The Jurisdiction refused ${sentCount === 1 ? 'this operation' : `these ${sentCount} operations`}` : held ? `${operations(sentCount)} ${held.title}` : `${operations(sentCount)} sent`}
					note={replaced || refused ? null : <p>{held ? 'Signed' : 'Sent'} at {formatMoment(sentBatch.firstSubmittedAt)}{hurries ? ' already, because a payment, a swap or an answer in it expires' : ''}. {held ? held.note
						: <>{wallet.jurisdiction || 'The Jurisdiction'} has not confirmed it yet. Speed it up only if it stalls.</>}</p>}>
					{replaced ? (
						<p role="alert" className="note issue" data-testid="batch-replaced">
							The Jurisdiction carried out another J-batch of this wallet instead of this one, most likely sent from another device. This one can no
							longer arrive, so none of it was done, and new operations wait until you decide. Look in Activity first. If the other J-batch already did
							all that is listed here, remove this one. If it already moved a part of this money, remove this one too and send only the rest,
							because signing it again would move that part twice. Otherwise sign it again.
						</p>
					) : gas}
					<FoundationFee fee={sentFee} catalog={feeCatalog} />
					{sentWarning ? <p role="alert" className="note issue">{sentWarning}</p> : null}
					<BatchFeeWarning read={feeRead} />
					{activeSpeedUp ? (
						<div className="batch-speed-confirm" role="alertdialog" aria-label="Confirm higher fee" data-testid="batch-speedup-confirm">
							<p className="note">{activeSpeedUp.message}</p>
							<div className="batch-actions">
								<button type="button" className="btn ghost" disabled={busy !== null} onClick={() => setSpeedUpPrompt(null)}>Cancel</button>
								<button type="button" className="btn primary" disabled={busy !== null || !commandReady || !feeRead.data || feeRead.loading || Boolean(feeRead.error)} onClick={() => void run('rebroadcast', activeSpeedUp)} data-testid="batch-speedup-accept">
									{busy === 'rebroadcast' ? 'Signing…' : 'Confirm speed-up'}
								</button>
							</div>
						</div>
					) : null}
					<div className="batch-actions">
						{replaced || refused || isHeld ? (
							<button type="button" className="btn sign" disabled={busy !== null || !commandReady || (!returnsToDraft && (sentFee === 'pending' || Boolean(sentWarning)))} onClick={() => void run('sign-again')} data-testid="batch-sign-again">
								{returnsToDraft ? (busy === 'sign-again' ? 'Returning…' : 'Return to draft')
									: busy === 'sign-again' ? 'Signing…' : sentFee === 'unavailable' ? 'Sign again with unconfirmed fee' : 'Sign again'}
							</button>
						) : null}
						{replaced || refused ? (
							<button type="button" className="btn ghost" disabled={busy !== null || !commandReady} onClick={() => void run('remove-sent')} data-testid="batch-remove-sent">
								{busy === 'remove-sent' ? 'Removing…' : 'Remove'}
							</button>
						) : (
							<button type="button" className="btn ghost" disabled={busy !== null || !commandReady || feeRead.loading || Boolean(feeRead.error)} onClick={() => void run('rebroadcast')}>
								{busy === 'rebroadcast' ? 'Signing…' : feeRead.data ? `Speed up · up to ${speedUpCost}` : held?.act ?? 'Re-send'}
							</button>
						)}
					</div>
				</BatchCard>
			) : null}
			{signed.map((batch, index) => (
				<BatchCard key={`signed-${index}`} title={`${operations(countBatchOps(batch))} signed`} batch={batch} wallet={wallet}
					note={<p>{sentCount || index ? 'This follows once the Jurisdiction confirms the previous transaction.' : 'Your wallet sends this automatically while it is open.'}</p>}>
					{mixed && index === 0 && queuedFee ? (
						<p className="note" role="status" data-testid="batch-first-signed-fee">
							{queuedFee === 'unavailable' ? 'The Foundation fee for the first signed transaction is unconfirmed.'
								: `Estimated Foundation fee for the first signed transaction · ${batchAmount(queuedFee.tokenId, queuedFee.amount, feeCatalog)}`}
						</p>
					) : null}
					{mode === 'signed' && index === 0 ? (
						<>
							<p className="note">Estimates cover the next transaction only.</p>
							{gasNow?.needed != null ? (
								<>
									<p className="note">Jurisdiction fee up to {formatFee(gasNow.needed, coin)} · {gasNow.sponsored ? 'paid by another key' : 'paid by your signer'}</p>
									{gas}
								</>
							) : gasNow?.chainError || gasRead.error ? <p className="note issue" role="status">The network fee is unavailable. Check your balance in <Link to="/assets">Assets</Link>.</p> : null}
							<FoundationFee fee={foundation} catalog={feeCatalog} />
							{warning ? <p role="alert" className="note issue">{warning}</p> : null}
						</>
					) : null}
				</BatchCard>
			))}
			{draftCount > 0 ? (
				<BatchCard title={`${operations(draftCount)} to sign`} batch={draft} wallet={wallet}
					clear={<button type="button" className="btn" disabled={busy !== null || clearBlocked || !commandReady} onClick={() => void run('clear')} data-testid="batch-clear">Remove all</button>}
					note={price && price.later.length > 0 ? <details><summary>You sign once, and it goes out in {1 + price.later.length} transactions.</summary><p>Dispute steps and moves never share one, so they go one after the other, by themselves, while this wallet is open. The price that you choose is for the first; each later one takes the price of its moment.</p></details> : null}>
					{back ? <p role="status" className="note issue" data-testid="batch-withdrawn">{back}</p> : null}
					<details className="batch-more">
						<summary data-testid="batch-add"><Icon name="plus" size={16} />Add another operation</summary>
						<BatchStarts />
					</details>
					{mixed ? (
						<p className="note" role="status" data-testid="batch-mixed-costs">
							{coverage ? <>
								Estimated Foundation fees at the current rate · {coverage.signedAmount ? batchAmount(coverage.tokenId, coverage.signedAmount, feeCatalog) : '0'} signed
								{' + '}{coverage.draftAmount ? batchAmount(coverage.tokenId, coverage.draftAmount, feeCatalog) : '0'} for this draft.
								{coverage.covered === null ? ' Check the queued transfers. A reserve operation may fail before fees.'
									: !coverage.covered ? ' Your Reserve may fall short before all transfers and fees are paid.'
									: debtNotice ? ' Fee coverage assumes the transfer succeeds.' : ' Your Reserve covers the estimated fees.'}
								{coverage.changesAtMs ? ` The rate changes at ${new Date(coverage.changesAtMs).toISOString().slice(0, 19).replace('T', ' ')} UTC.` : null}
							</> : 'The Foundation estimate below covers this draft only. Earlier transfers and fees can change your available Reserve.'}
							{sentCount === 0 ? ' The network price applies only to the next transaction. Later fees and payers may differ.' : null}
						</p>
					) : null}
					<FoundationFee fee={foundation} catalog={feeCatalog} />
					{price ? <GasChoice price={price} pick={pick} onPick={setPick} chainId={chainId} depository={depository} network={wallet.jurisdiction} native={gasNow?.native ?? null} sponsored={gasNow?.sponsored === true} /> : null}
					{price?.tip != null && draft.counterDisputes.length + draft.revealSecrets.length + draft.hashLadderRegistrations.length > 0
						? <p className="note">The step with a deadline may raise its own price by itself, so that it arrives in time.</p> : null}
					{warning ? <p role="alert" className="note issue">{warning}</p> : null}
					{sentCount > 0 ? null : gas}
					<div className="batch-actions">
						<button type="button" className="btn sign" disabled={busy !== null || !canSign} onClick={() => void run('broadcast')} data-testid="batch-broadcast">
							{busy === 'broadcast' ? 'Signing…' : foundation === 'unavailable' ? 'Sign with unconfirmed fee' : `Sign and send ${operations(draftCount)}`}
						</button>
					</div>
					{sentCount > 0 ? (
						<p className="note">{holdsDispute ? 'The steps of a dispute follow by themselves once the Jurisdiction confirms the ones above. You sign everything else here.' : 'You can sign or remove these once the Jurisdiction confirms the ones above.'}</p>
					) : wallet.accounts.some(account => account.disputed) ? (
						<p className="note">A step with a deadline, such as the answer in a dispute, leaves by itself. The rest of this list waits for you to sign it.</p>
					) : null}
					{holdsDispute ? <p className="note">Remove all removes everything except the steps of an open dispute.</p> : null}
				</BatchCard>
			) : null}
		</div>
	);
}

/** What the menu says about the J-batch of this wallet. A refusal is not in the frame, so it is read while a batch is out. */
export function useBatchMark(wallet: WalletView): ReturnType<typeof batchMark> {
  const core = wallet.frame?.activeEntity?.core;
  const state = core?.entityId?.toLowerCase() === wallet.entityId ? core.jBatchState : undefined;
  const sending = useChainRead<JGasCheck>('j-gas', state?.sentBatch ? wallet.entityId : null).data;
  return batchMark(state, sending?.failure);
}
