import type { TokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { HOME, PageHead } from '../components/PageHead';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { cashPosition, tokenPosition, type Position } from '../components/rcpan/position';
import { ValueBar } from '../components/value/VisualValue';
import { CopyId } from '../components/CopyId';
import { ErrorText } from '../components/ErrorText';
import { GasNotice } from '../components/GasNotice';
import { UnknownEntityNote, WithdrawSheet } from '../components/WithdrawSheet';
import { accountChoices, entityChoice, tokenChoices } from '../components/choices';
import { Picker } from '../components/Picker';
import { useAnswer, useSending } from '../runtime/open-forms';
import { useApp } from '../runtime/store';
import { useChainRead, useSubmission } from '../runtime/hooks';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { mayChargeMove } from '@xln/core/jurisdiction/machine/batch/fee';
import { sendEntityTxs } from '../runtime/tx';
import { buildAddTokenTx } from '../runtime/financial/manage';
import { getEmbeddedEnv } from '../runtime/adapter';
import { peekXLN } from '../runtime/xln-loader';
import { formatExactMoney, formatLimit, formatMoney, amountInputText, signableAmount } from '../runtime/format';
import { getTokenMeta, knownTokenIds } from '../runtime/token-meta';
import { hasDollarRate } from '../runtime/financial/prices';
import {
	MOVE_ENDPOINTS,
	approveDepository,
	approveDepositoryMax,
	availableAt,
	reservePreview,
	awaitingCounterparty,
	buildMoveRouteSteps,
	foreignRecipient,
	hasSentBatch,
	isExternalTransferMoveRoute,
	isMoveRouteSupported,
	isSameOwnAccountRoute,
	isUnknownEntity,
	normalizeMoveRecipient,
	resolveMoveJurisdictionMode,
	routeRequiresExplicitExternalAllowance,
	sendDirectMove,
	buildMoveTxs,
	validateMove,
	type MoveEndpoint,
	type MoveIntent,
} from '../runtime/financial/move';
import { moveTargetCounterparties } from '../runtime/financial/move-targets';
import { isNumbered, readOwnShareLock, type OwnShareLock } from '../runtime/financial/ownership';
import { ownShareStays } from '../runtime/financial/ownership-activation';
import { displayEntityName, useWallet } from '../runtime/views';
import { paymentReviewHref, readPaymentFunding } from '../runtime/financial/payment-funding';
import { batchFundsAccount, claimFundingSubmission, fundingSubmissionKey, releaseFundingSubmission, useFundingSubmission } from '../runtime/financial/funding-submission';
import { useI18n } from '../i18n/useI18n';

const PLACE_LABEL: Record<MoveEndpoint, { title: string; hint: Record<'from' | 'to', string> }> = {
	external: { title: 'External on-chain', hint: { from: 'In your own address', to: 'Any address on the network' } },
	reserve: { title: 'Reserve', hint: { from: 'Held for you in the xln contract', to: 'Held for you in the xln contract' } },
	account: { title: 'Account', hint: { from: 'With a hub, backed by collateral', to: 'With a hub, for instant payments' } },
};
/** All nine transitions across External on-chain, Reserve and Account are offered. */
const isOffered = (from: MoveEndpoint, to: MoveEndpoint): boolean => isMoveRouteSupported(from, to);

/** Hoisted out of Move render so buttons never unmount and lose focus on re-render. */
function MovePlaceCard({
	place,
	side,
	active,
	value,
	unsecured,
	position,
	disabled,
	symbol,
	decimals,
	onSelect,
}: {
	place: MoveEndpoint;
	side: 'from' | 'to';
	active: boolean;
	value: bigint;
	unsecured: bigint;
	position: Position | null;
	disabled: boolean;
	symbol: string;
	decimals: TokenDecimals;
	onSelect: () => void;
}) {
	return (
		<button type="button" className={`mode-card${active ? ' active' : ''}`} disabled={disabled} onClick={onSelect} data-testid={`move-${side}-${place}`}>
			<span className="t">{PLACE_LABEL[place].title}</span>
			<span className="s">{PLACE_LABEL[place].hint[side]}</span>
			<span className="v num">
				{place === 'account' && value === 0n && unsecured > 0n
					? <>
						{formatLimit(unsecured, decimals)} {symbol}
						<span className="s whole">
							{formatLimit(value, decimals)} can be moved now, {formatLimit(unsecured, decimals)} is unsecured
						</span>
					</>
					: <>{formatLimit(value, decimals)} {symbol}</>}
			</span>
			{position ? <ValueBar position={position} plain={place !== 'account'} /> : null}
		</button>
	);
}

const isPlace = (value: string | null): value is MoveEndpoint => value === 'external' || value === 'reserve' || value === 'account';

/**
 * Move money between the signer wallet, reserve and bilateral Accounts.
 * Reserve legs queue in the on-chain batch; Account legs open a bilateral settlement.
 */
export function Move() {
	const { t } = useI18n();
	const amountId = useId();
	const receivingAddressId = useId();
	const navigate = useNavigate();
	const [params] = useSearchParams();
	const entityId = useApp(s => s.activeEntityId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const wallet = useWallet(entityId);
	const [from, setFrom] = useAnswer<MoveEndpoint>('move.from', isPlace(params.get('from')) ? params.get('from') as MoveEndpoint : 'reserve');
	const [to, setTo] = useAnswer<MoveEndpoint>('move.to', isPlace(params.get('to')) ? params.get('to') as MoveEndpoint : 'account');
	const [pickedToken, setTokenId] = useAnswer<number | null>('move.tokenId', Number(params.get('token')) || null);
	const tokenCatalog = useApp(s => s.tokenCatalog);
	const tokenId: number = pickedToken ?? knownTokenIds(tokenCatalog)[0] ?? 0;
	const [amountText, setAmountText] = useAnswer('move.amountText', params.get('amount') ?? '');
	const [sourceAccountId, setSourceAccountId] = useAnswer('move.sourceAccountId', params.get('account')?.toLowerCase() ?? '');
	const [targetHubId, setTargetHubId] = useAnswer('move.targetHubId', params.get('account')?.toLowerCase() ?? '');
	const [targetEntityId, setTargetEntityId] = useAnswer('move.targetEntityId', '');
	const [reserveRecipientId, setReserveRecipientId] = useAnswer('move.reserveRecipientId', '');
	const [externalRecipient, setExternalRecipient] = useAnswer('move.externalRecipient', '');
	const [reviewing, setReviewing] = useState(false);
	/** The token this page already asked for. Directors and the hub answer later, and until then a second press would ask twice. */
	const [askedToken, setAskedToken] = useState('');
	const { busy, submit } = useSubmission<'move' | 'approve' | 'approve-max' | 'token'>();
	useSending(busy !== null);
	const fundingRequest = useMemo(() => {
		try { return { funding: readPaymentFunding(params), error: '' }; }
		catch (error) { return { funding: null, error: error instanceof Error ? error.message : String(error) }; }
	}, [params]);
	const funding = fundingRequest.funding;
	const fundingKey = funding ? fundingSubmissionKey(funding.draft.entityId, funding.accountId, funding.draft.tokenId) : '';
	const admissionPending = useFundingSubmission(fundingKey);
	const batches = wallet.frame?.activeEntity?.core?.jBatchState;
	const fundingSubmitted = admissionPending || Boolean(funding && [batches?.batch, batches?.sentBatch?.batch, ...(batches?.recoveryBatches ?? [])].some(batch => batchFundsAccount(batch, funding.draft.entityId, funding.accountId, funding.draft.tokenId)));
	const [fundingStarted, setFundingStarted] = useState(fundingSubmitted);
	useEffect(() => { if (fundingSubmitted) setFundingStarted(true); }, [fundingSubmitted]);
	const fundingOwnerMatches = !funding || funding.draft.entityId === wallet.entityId;
	const fundedAccount = funding ? wallet.accounts.find(account => account.counterpartyId === funding.accountId) : null;
	const fundedCapacity = fundedAccount?.tokens.find(token => token.tokenId === funding?.draft.tokenId)?.derived.outCapacity ?? 0n;
	const fundingReady = Boolean(funding && fundingOwnerMatches && fundedAccount && !fundedAccount.disputed && fundedCapacity >= funding.requiredCapacity);
	useEffect(() => {
		if (funding && fundingStarted && fundingReady) {
			releaseFundingSubmission(fundingKey);
			navigate(paymentReviewHref(funding.draft), { replace: true });
		}
	}, [funding, fundingStarted, fundingReady, fundingKey, navigate]);

	const meta = getTokenMeta(tokenId);
	const reserves = wallet.frame?.activeEntity?.core?.reserves;
	const ownShare = isNumbered(wallet.entityId) &&
		(meta.symbol === `CONTROL-${BigInt(wallet.entityId)}` || meta.symbol === `DIVIDEND-${BigInt(wallet.entityId)}`);
	const [ownership, setOwnership] = useState<{ entityId: string; tokenId: number; share: OwnShareLock | null; error: string } | null>(null);
	useEffect(() => {
		if (!ownShare || !wallet.signerId) return;
		let current = true;
		const { entityId, signerId } = wallet;
		void readOwnShareLock(entityId, signerId, tokenId).then(
			share => { if (current) setOwnership({ entityId, tokenId, share, error: '' }); },
			error => { if (current) setOwnership({ entityId, tokenId, share: null, error: error instanceof Error ? error.message : String(error) }); },
		);
		return () => { current = false; };
	}, [ownShare, tokenId, wallet.entityId, wallet.signerId, reserves]);
	const externalWallet = useApp(s => s.externalWallet);
	const external = useMemo(() => (externalWallet?.rows ?? [])
		.filter(row => row.tokenId > 0 && !row.error)
		.map(row => ({ tokenAddress: row.address, tokenId: row.tokenId, balance: row.balance, allowance: row.allowance })),
	[externalWallet]);
	const externalRow = external.find(row => row.tokenId === tokenId) ?? null;
	const accounts = wallet.accounts.filter(account => !account.disputed);
	const firstAccount = accounts[0]?.counterpartyId ?? '';
	const recipientId = targetEntityId.trim().toLowerCase() || wallet.entityId;
	const targetAccounts = moveTargetCounterparties({
		self: wallet.entityId,
		recipient: recipientId,
		accounts,
		summaries: wallet.summaries,
		jurisdiction: wallet.frame?.activeEntity?.core?.config.jurisdiction,
	});
	useEffect(() => {
		if (!sourceAccountId && firstAccount) setSourceAccountId(firstAccount);
		if (!targetHubId && firstAccount && recipientId === wallet.entityId) setTargetHubId(firstAccount);
	}, [firstAccount, sourceAccountId, targetHubId, recipientId, wallet.entityId]);

	const amount = signableAmount(amountText, meta) ?? 0n;
	// Local runtimes expose J-adapter mode directly; remote wallets fall back to jurisdiction chainId.
	const env = getEmbeddedEnv();
	const xln = peekXLN();
	const jurisdiction = wallet.frame?.activeEntity?.core?.config.jurisdiction;
	const chainId = jurisdiction?.chainId;
	const jurisdictionMode = resolveMoveJurisdictionMode(env, xln, wallet.entityId, wallet.signerId, chainId);
	const intent: MoveIntent = {
		from,
		to,
		tokenId,
		amount,
		sourceAccountId,
		targetEntityId: recipientId,
		targetHubId: targetAccounts.some(account => account.counterpartyId === targetHubId) ? targetHubId : '',
		reserveRecipientId: reserveRecipientId.trim().toLowerCase() || wallet.entityId,
		externalRecipient: normalizeMoveRecipient(externalRecipient, jurisdictionMode),
		tokenAddress: externalRow?.tokenAddress ?? '',
	};
	const ownShares = ownShare && ownership?.entityId === wallet.entityId && ownership.tokenId === tokenId ? ownership : null;
	const shareStays = Boolean(ownShares?.share && ownShareStays(ownShares.share, wallet.entityId, intent));
	const shareIssue = shareStays ? 'These shares cannot leave the reserve.' : ownShare && !ownShares ? 'Checking whether these shares are in circulation…' : null;
	const needsRate = from === 'reserve' && batches && mayChargeMove(wallet.entityId, batches.batch);
	const quote = useChainRead<JGasCheck>('j-gas', needsRate ? wallet.entityId : null).data?.foundationFee;
	const preview = reservePreview(wallet, batches?.batch, from === 'reserve' ? { ...intent, quote } : undefined);
	const fee = preview?.fee;
	const available = availableAt(from, wallet, tokenId, sourceAccountId, external, to, preview);
	const credit = accounts
		.filter(account => from !== 'account' || account.counterpartyId === sourceAccountId)
		.map(account => ({ id: account.counterpartyId, label: account.label, owed: account.tokens.find(token => token.tokenId === tokenId)?.derived.outPeerCredit ?? 0n }))
		.find(entry => entry.owed > 0n);
	const targetAccount = recipientId === wallet.entityId
		? accounts.find(account => account.counterpartyId === intent.targetHubId) ?? null
		: null;
	const targetAccountSigned = recipientId !== wallet.entityId || Boolean(targetAccount && targetAccount.frameHeight >= 1);
	const targetAccountHasToken = recipientId !== wallet.entityId
		|| Boolean(targetAccount && targetAccount.tokens.some(token => token.tokenId === intent.tokenId));
	const addsToken = to === 'account' && targetAccountSigned && !targetAccountHasToken;
	const tokenRequest = `${wallet.entityId}:${intent.targetHubId}:${tokenId}`;
	const tokenAsked = askedToken === tokenRequest;
	const awaiting = awaitingCounterparty(wallet, from, sourceAccountId);
	const recipient = foreignRecipient(wallet.entityId, intent);
	const directTransfer = isExternalTransferMoveRoute(from, to);
	const sameDirectRecipient = directTransfer && Boolean(wallet.signerId && intent.externalRecipient && intent.externalRecipient.toLowerCase() === wallet.signerId.toLowerCase());
	const sameAccountRoute = isSameOwnAccountRoute(wallet.entityId, intent);
	const issue = fundingRequest.error || shareIssue || (meta.verified ? null : 'The Jurisdiction has not confirmed this currency yet. Try again in a moment.')
		|| (!fundingOwnerMatches ? 'Switch back to the entity that owns this payment.' : null)
		|| (funding && hasSentBatch(wallet.frame) ? 'Wait until the network confirms your J-batch.' : null)
		|| (sameAccountRoute ? 'Choose another place in To' : null)
		|| (sameDirectRecipient ? 'This is your own address. The money is already there.' : null)
		|| validateMove({
			intent,
			self: wallet.entityId,
			available,
			awaiting,
			sentBatch: hasSentBatch(wallet.frame),
			allowance: externalRow?.allowance ?? null,
			targetAccountSigned,
			targetAccountHasToken,
		});
	const needsAllowance = routeRequiresExplicitExternalAllowance(from, to) && amount > 0n && (externalRow?.allowance ?? 0n) < amount;
	const destination = to === 'reserve' ? intent.reserveRecipientId : recipientId;
	const steps = buildMoveRouteSteps(from, to, {
		targetEntityLabel: intent.targetEntityId === wallet.entityId ? 'you' : displayEntityName(wallet.names, intent.targetEntityId),
		targetHubLabel: displayEntityName(wallet.names, targetHubId),
		reserveRecipientLabel: intent.reserveRecipientId === wallet.entityId ? 'your reserve' : displayEntityName(wallet.names, intent.reserveRecipientId),
		hasRemoteReserveRecipient: intent.reserveRecipientId !== wallet.entityId,
	});

	/** A transfer from the own address has no place in a J-batch and leaves at once. All else is added, and the person signs it on the J-batch page. */
	const go = async (): Promise<string | null> => {
		if (!wallet.signerId || fundingSubmitted || issue) return null;
		let txHash: string | null = null;
		await submit('move', async () => {
			if (directTransfer) {
				txHash = await sendDirectMove(wallet.entityId, wallet.signerId, intent);
				setAmountText('');
				return;
			}
			if (funding) claimFundingSubmission(fundingKey);
			try {
				await sendEntityTxs(wallet.entityId, wallet.signerId, buildMoveTxs(wallet.entityId, intent));
			} catch (error) {
				if (funding) releaseFundingSubmission(fundingKey);
				throw error;
			}
			toast(from === 'account' ? `Asked ${displayEntityName(wallet.names, sourceAccountId)} to sign` : 'Added to your J-batch', 'info', 'move-submitted');
			navigate('/batch', funding ? { state: { payment: paymentReviewHref(funding.draft) } } : undefined);
		});
		return txHash;
	};
	const approve = async (max = false): Promise<void> => {
		if (!wallet.signerId || !externalRow) return;
		await submit(max ? 'approve-max' : 'approve', async () => {
			if (max) await approveDepositoryMax(wallet.entityId, wallet.signerId, externalRow.tokenAddress, tokenId);
			else await approveDepository(wallet.entityId, wallet.signerId, externalRow.tokenAddress, amount, tokenId);
			toast(max ? `The xln contract may now take any amount of ${meta.symbol} from your own address` : `The xln contract may now take ${formatExactMoney(amount, meta.decimals)} ${meta.symbol} from your own address`, 'info', 'move-approve');
		});
	};
	const addToken = async (): Promise<void> => {
		if (!wallet.signerId) return;
		const signerId = wallet.signerId;
		await submit('token', async () => {
			await sendEntityTxs(wallet.entityId, signerId, [buildAddTokenTx(intent.targetHubId, tokenId)]);
			setAskedToken(tokenRequest);
			toast(`Asked ${displayEntityName(wallet.names, intent.targetHubId)} to accept ${meta.symbol}`, 'info', 'move-add-token');
		});
	};
	// A payment that waits for its top-up has already named the token.
	const tokens = tokenChoices(funding ? [tokenId] : knownTokenIds(), undefined, (id, { decimals, verified }) => verified
		? { fact: formatLimit(availableAt(from, wallet, id, sourceAccountId, external, to, preview), decimals) } : {});
	const accountIdFor = (side: 'from' | 'to'): string =>
		side === 'from' ? (sourceAccountId || firstAccount) : (intent.targetHubId || firstAccount);
	const placeAmount = (place: MoveEndpoint, side: 'from' | 'to' = 'from'): bigint =>
		availableAt(place, wallet, tokenId, place === 'account' ? accountIdFor(side) : '', external, side === 'from' ? to : from, preview);

	// Open on a source that holds money: an empty default source is a dead form. A source the user
	// picked, or one named in the link, is never overridden.
	const sourceChosen = useRef(isPlace(params.get('from')));
	const pickFrom = (place: MoveEndpoint): void => {
		sourceChosen.current = true;
		setFrom(place);
		if (!isOffered(place, to)) setTo('account');
	};
	const funded = (['reserve', 'external', 'account'] as const).find(place => placeAmount(place) > 0n) ?? null;
	useEffect(() => {
		if (sourceChosen.current || funding || !funded || funded === from) return;
		if (placeAmount(from) > 0n) {
			sourceChosen.current = true;
			return;
		}
		sourceChosen.current = true;
		setFrom(funded);
		if (to === funded) setTo(funded === 'account' ? 'reserve' : 'account');
		// placeAmount reads the same wallet/external inputs that `funded` already depends on.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [funded, funding, from, to]);

	const placePosition = (place: MoveEndpoint, value: bigint, side: 'from' | 'to'): Position | null => {
		if (place !== 'account') return cashPosition(tokenId, value, 0n);
		const account = wallet.accounts.find(account => account.counterpartyId === accountIdFor(side));
		const lane = account?.tokens.find(token => token.tokenId === tokenId);
		return account && lane ? tokenPosition(lane, account) : null;
	};

	const placeUnsecured = (place: MoveEndpoint, side: 'from' | 'to'): bigint => {
		if (place !== 'account') return 0n;
		const account = wallet.accounts.find(account => account.counterpartyId === accountIdFor(side));
		const lane = account?.tokens.find(token => token.tokenId === tokenId);
		return lane?.derived.outPeerCredit ?? 0n;
	};

	return (
		<div className="screen fade-in">
			<PageHead
				title={t('move.title')}
				parent={HOME}
				actions={<Picker compact label={t('move.token')} choices={tokens} value={tokenId} onChange={setTokenId} testId="move-token" />}
			/>

			<div className="two-col pay">
				<div className="stack">
					{funding ? (
						<div className="card tight" data-testid="move-payment-context">
							<b>Top up for your payment</b>
							<p className="note">{funding.draft.amount} {getTokenMeta(funding.draft.tokenId).symbol} to {displayEntityName(wallet.names, funding.draft.to)}. Your payment stays saved.</p>
							<p className="note" role="status">{fundingSubmitted ? 'Waiting until the money is in the account. Then you review the payment and its fees.' : 'Move the money into the account first. You confirm the payment itself after that.'}</p>
							<button type="button" className="btn quiet" onClick={() => navigate(paymentReviewHref(funding.draft))} data-testid="move-return-payment">Back to payment review</button>
						</div>
					) : null}
					{fundingRequest.error ? <p className="note" role="alert">{fundingRequest.error}</p> : null}
					<div>
						<div className="caps" style={{ marginBottom: 8 }}>
							From
						</div>
						<div className="mode-grid places">
							{MOVE_ENDPOINTS.map(place => {
								const value = placeAmount(place, 'from');
								return (
									<MovePlaceCard
										key={`from-${place}`}
										place={place}
										side="from"
										active={from === place}
										value={value}
										unsecured={placeUnsecured(place, 'from')}
										position={placePosition(place, value, 'from')}
										disabled={Boolean(funding && place === 'account') || fundingSubmitted}
										symbol={meta.symbol}
										decimals={meta.decimals}
										onSelect={() => pickFrom(place)}
									/>
								);
							})}
						</div>
					</div>
					<div>
						<div className="caps" style={{ marginBottom: 8 }}>
							To
						</div>
						<div className="mode-grid places">
							{MOVE_ENDPOINTS.map(place => {
								const value = placeAmount(place, 'to');
								return (
									<MovePlaceCard
										key={`to-${place}`}
										place={place}
										side="to"
										active={to === place}
										value={value}
										unsecured={placeUnsecured(place, 'to')}
										position={placePosition(place, value, 'to')}
										disabled={!isOffered(from, place) || Boolean(funding && place !== 'account') || fundingSubmitted}
										symbol={meta.symbol}
										decimals={meta.decimals}
										onSelect={() => setTo(place)}
									/>
								);
							})}
						</div>
					</div>

					<div className="field">
						<div className="field-head">
							<label htmlFor={amountId}>{t('move.amount')}</label>
							<button type="button" className="more" disabled={Boolean(funding) || fee === 'unavailable'} onClick={() => setAmountText(amountInputText(available, meta.decimals))}>
								{fee === 'unavailable' ? 'Before fees' : preview?.debtNotice ? 'Estimated maximum' : 'up to'} {formatExactMoney(available, meta.decimals)} {meta.symbol}
							</button>
						</div>
						<input id={amountId} className="input big" placeholder="0.00" inputMode="decimal" readOnly={Boolean(funding)} value={amountText} onChange={event => setAmountText(event.target.value)} data-testid="move-amount" />
					</div>

					{preview?.debtNotice ? (
						<p className="note" role="status" data-testid="move-debt-estimate">{preview.debtNotice} <Link to="/assets">Review debts in Assets</Link></p>
					) : null}
					{fee === 'unavailable' ? (
						<p className="note" role="status">The maximum after fees is unconfirmed. Review the J-batch before signing.</p>
					) : fee ? (
						<p className="note">Estimated Foundation fee from your Reserve · {fee.tokenId === tokenId && meta.verified
							? `${formatExactMoney(fee.amount, meta.decimals)} ${meta.symbol}`
							: `${fee.amount} base units of token #${fee.tokenId}`}. {fee.tokenId === tokenId
							? 'The maximum includes this deduction.' : 'Keep this amount in the fee token.'}</p>
					) : null}
					{credit && (available === 0n || amount > available) ? (
						<p className="note" data-testid="move-credit-note">
							{credit.label} owes you {formatMoney(credit.owed, meta.decimals)} {meta.symbol} without collateral.{' '}
							{hasDollarRate(asTokenId(tokenId))
								? <><Link to={`/accounts/${credit.id}`}>Ask {credit.label} to cover it</Link> before withdrawing.</>
								: `It locks collateral on its own only for tokens with a price. You can pay or swap these now. To withdraw them, its operator has to deposit them first.`}
						</p>
					) : null}

					{from === 'account' ? (
						<div className="field">
							<span className="field-label">From your account with</span>
							<Picker
								label="From your account with"
								testId="move-source-account"
								choices={accountChoices(accounts, ({ counterpartyId }) => ({
									fact: `${formatLimit(availableAt('account', wallet, tokenId, counterpartyId, external, to, preview), meta.decimals)} ${meta.symbol}`,
								}))}
								value={sourceAccountId || null}
								onChange={setSourceAccountId}
								empty="You have no account yet."
							/>
						</div>
					) : null}
					{to === 'account' ? (
						<div className="field">
							<span className="field-label">Into an account with</span>
							<Picker
								label="Into an account with"
								testId="move-target-hub"
								disabled={Boolean(funding)}
								choices={targetAccounts.map(({ counterpartyId, label }) =>
									entityChoice({ entityId: counterpartyId, label, isHub: wallet.hubs.has(counterpartyId) }))}
								value={intent.targetHubId || null}
								onChange={setTargetHubId}
								placeholder="Choose an account"
							/>
						</div>
					) : null}
					{to === 'reserve' || (to === 'account' && !funding) ? (
						<details key={to} className="disclosure" style={{ marginBottom: 12 }}>
							<summary data-testid="move-recipient-summary">
								{destination !== wallet.entityId
									? `Recipient · ${displayEntityName(wallet.names, destination)}`
									: to === 'reserve' ? "Send to someone else's reserve" : 'Send to someone else'}
							</summary>
							<div className="field" style={{ marginTop: 8 }}>
								<span className="field-label">Recipient entity ID · leave empty for yourself</span>
								<Picker label="Recipient" testId="move-recipient-directory" placeholder="Choose by name" empty="No other entity is known yet."
									value={(to === 'reserve' ? reserveRecipientId : targetEntityId).toLowerCase() || null}
									choices={wallet.summaries.filter(summary => summary.entityId.toLowerCase() !== wallet.entityId)
										.map(summary => entityChoice({ entityId: summary.entityId.toLowerCase(), label: summary.label || 'No name', isHub: summary.isHub }))}
									onChange={id => {
										if (to === 'reserve') setReserveRecipientId(id);
										else {
											setTargetEntityId(id);
											setTargetHubId('');
										}
									}} />
								<input
									className="input"
									placeholder="0x… entity id"
									aria-label="Recipient entity ID, leave empty for yourself"
									data-testid="move-recipient-entity"
									value={to === 'reserve' ? reserveRecipientId : targetEntityId}
									onChange={event => {
										if (to === 'reserve') setReserveRecipientId(event.target.value);
										else {
											setTargetEntityId(event.target.value);
											setTargetHubId('');
										}
									}}
								/>
							</div>
							{recipient && isUnknownEntity(wallet, recipient) ? <UnknownEntityNote /> : null}
						</details>
					) : null}
					{to === 'external' ? (
						<div className="field">
							<label className="field-label" htmlFor={receivingAddressId}>Receiving address</label>
							<input id={receivingAddressId} className="input" placeholder={jurisdictionMode === 'tron' ? 'T… or 0x…' : '0x…'} value={externalRecipient} onChange={event => setExternalRecipient(event.target.value)} data-testid="move-external-recipient" />
						</div>
					) : null}

					<div className="actions">
						{addsToken ? (
							<button type="button" className="btn primary" disabled={busy !== null || !commandReady || shareStays || tokenAsked} onClick={() => void addToken()} data-testid="move-add-token">
								{busy === 'token' || tokenAsked ? 'Adding…' : `Add ${meta.symbol}`}
							</button>
						) : null}
						{needsAllowance ? (
							<>
								<button type="button" className="btn" disabled={busy !== null || !commandReady || amount <= 0n} onClick={() => void approve(false)} data-testid="move-approve">
									{busy === 'approve' ? 'Allowing…' : `Allow ${formatExactMoney(amount, meta.decimals)} ${meta.symbol}`}
								</button>
								<button type="button" className="btn ghost" disabled={busy !== null || !commandReady} onClick={() => void approve(true)} data-testid="move-approve-max">
									{busy === 'approve-max' ? 'Allowing…' : 'Allow any amount'}
								</button>
							</>
						) : null}
						<button type="button" className={`btn ${addsToken ? 'ghost' : 'primary'}`} disabled={busy !== null || !commandReady || fundingSubmitted || Boolean(issue) || needsAllowance} onClick={() => (to === 'external' || recipient ? setReviewing(true) : void go())} data-testid={directTransfer ? 'move-now' : 'move-draft'}>
							{directTransfer ? 'Review transfer' : busy === 'move' ? 'Adding…' : 'Add to J-batch'}
						</button>
					</div>
					{ownShares?.error ? (
						<div className="note" role="alert">
							This wallet could not check whether {meta.symbol} shares are in circulation. The network may refuse this move.
							<ErrorText message={ownShares.error} />
						</div>
					) : null}
					{shareStays && ownShares?.share ? (
						<p className="notice" role="alert" data-testid={`move-${ownShares.share.shareClass}-stays`}>
							{meta.symbol} shares are in circulation. Your organization can move these shares only to its reserve or to its treasury{' '}
							<CopyId value={ownShares.share.treasury} label="Treasury address" />.
						</p>
					) : addsToken ? (
						<p className="note">Your account with {displayEntityName(wallet.names, intent.targetHubId)} does not hold {meta.symbol} yet. Add it once, then send. No chain transaction, no fee.</p>
					) : (amountText || from === 'external' || sameAccountRoute) && issue ? (
						<p className="note issue">{issue}</p>
					) : null}
					{awaiting ? <p className="note"><Link to={`/accounts/${sourceAccountId}`} data-testid="move-open-settlement">Open the settlement</Link></p> : null}

					{directTransfer ? <GasNotice entityId={wallet.entityId} chainId={chainId} depository={jurisdiction?.depositoryAddress} network={wallet.jurisdiction} paidBy="signer" /> : null}
				</div>

				<div className="aside">
					{!sameAccountRoute ? (
					<div className="card">
						<h3 className="caps">What happens</h3>
						<div className="tl">
							{steps.map(step => (
								<div key={step} className="ev">
									<div className="t">{step.replace(/^\d+\.\s*/, '')}</div>
								</div>
							))}
						</div>
						{from === 'account' || to === 'account' ? (
							<p className="note" style={{ marginTop: 12 }}>
								{from === 'account'
									? 'The hub signs first. Then the money moves on the network.'
									: 'Your money is locked in the xln contract for this account, and you can spend it at once.'}
							</p>
						) : null}
					</div>
					) : null}
					{from === 'external' && external.length === 0 ? (
						<div className="card">
							<p className="note">Nothing in your own address yet. Deposits appear here once the network confirms them.</p>
						</div>
					) : null}
				</div>
			</div>
			{reviewing ? (
				<WithdrawSheet
					wallet={wallet}
					intent={intent}
					busy={busy !== null || !commandReady || Boolean(issue)}
					onConfirm={go}
					onClose={sent => {
						setReviewing(false);
						if (sent) navigate('/');
					}}
				/>
			) : null}
		</div>
	);
}
