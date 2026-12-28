import type { ProposalAction } from '@xln/core/entity/types';
import { safeStringify } from '@xln/core/protocol/serialization';
import type { CrossJurisdictionSwapLeg, CrossJurisdictionSwapRoute } from '@xln/core/types/cross-jurisdiction';
import type { EntityTx } from '@xln/core/types/entity-tx';
import { displayEntityName, formatExactMoney, formatMoment, formatMoney, formatUsdMinor, PRICE_DECIMALS } from '../format';
import type { TokenCatalogEntry } from '../token-meta';
import type { WalletView } from '../views';
import { percentOf, termLabel } from './lending';
import { describeSettlementOp, formatSettlementAmount, settlementView } from './manage';
import { tokenCatalogMeta } from './swap-assets/metadata';

/** How this wallet calls the people, tokens and networks of a draft. */
export type DraftWords = {
	self: string;
	/** The network of the company. */
	here: string;
	/** The same network as an order names it. An Entity id does not tell a network: another one may have the same number. */
	stack: string;
	name: (entityId: string) => string;
	/** Who gets money is shown with the whole id: a short one can be imitated. */
	payee: (entityId: string) => string;
	token: (tokenId: number) => string;
	money: (tokenId: number, amount: bigint) => string;
	/** The transactions that wait for "Sign and send". */
	prepared: string;
	/** What a settlement moves, when the account still holds it. */
	terms: (counterpartyId: string, workspaceHash: string) => string;
};

export function draftWords(
	wallet: Pick<WalletView, 'entityId' | 'jurisdiction' | 'names' | 'accounts'> & { stack: string },
	catalog: readonly TokenCatalogEntry[],
	prepared: string,
): DraftWords {
	const self = wallet.entityId;
	const money = (tokenId: number, amount: bigint): string =>
		formatSettlementAmount(tokenId, amount, catalog, formatExactMoney);
	return {
		self,
		here: wallet.jurisdiction || 'the chain',
		stack: wallet.stack,
		name: id => (id.toLowerCase() === self ? 'our company' : displayEntityName(wallet.names, id, true)),
		payee: id => {
			const name = wallet.names.get(id.toLowerCase())?.trim();
			return id.toLowerCase() === self ? 'our company' : name ? `${name} (${id})` : id;
		},
		token: tokenId => {
			const { symbol, verified } = tokenCatalogMeta(catalog, tokenId);
			return verified ? `${symbol} (#${tokenId})` : `token #${tokenId}`;
		},
		money,
		prepared,
		terms: (counterpartyId, workspaceHash) => {
			const account = wallet.accounts.find(entry => entry.counterpartyId === counterpartyId.toLowerCase());
			const view = account && settlementView(account.doc, account.isLeft);
			return view?.workspaceHash === workspaceHash
				? view.ops.map(op => describeSettlementOp(op, money, view.proposedByUs, account?.isLeft)).join('; ')
				: 'its terms are not in this account any more, so do not approve it';
		},
	};
}

type Say = (tx: EntityTx, words: DraftWords) => string | null;

const note = (text: string | undefined): string => (text?.trim() ? ` Note: “${text.trim()}”.` : '');

/** An outside address stands left-padded to 32 bytes. The person must see the address itself. */
const outsideAddress = (value: string): string =>
	/^0x0{24}[0-9a-f]{40}$/i.test(value) ? `0x${value.slice(26)}` : value;

const through = (route: readonly string[], { name }: DraftWords): string =>
	route.length > 2 ? ` through ${route.slice(1, -1).map(name).join(', ')}` : '';

const payment: Say = (tx, words) => {
	const { money, name, payee } = words;
	switch (tx.type) {
		case 'htlcPayment': {
			const { amount, description, maxSenderDebit, route, targetEntityId, tokenId } = tx.data;
			return `Pay ${money(tokenId, amount)} to ${payee(targetEntityId)}${through(route, words)}. With all fees it takes at most ${money(tokenId, maxSenderDebit)}.${note(description)}`;
		}
		case 'directPayment': {
			const { amount, deliveryMode, description, route, senderAmount, targetEntityId, tokenId, trustedGatewayEntityId } = tx.data;
			const trusted = deliveryMode === 'trusted'
				? ` ${trustedGatewayEntityId ? name(trustedGatewayEntityId) : 'The hub'} takes the money at once and passes it on when the receiver opens the wallet. We cannot take it back.`
				: '';
			const total = senderAmount === undefined ? '' : ` With the fee it takes ${money(tokenId, senderAmount)}.`;
			return `Pay ${money(tokenId, amount)} to ${payee(targetEntityId)}${through(route, words)}.${total}${trusted}${note(description)}`;
		}
		case 'resolveHtlcLock':
			return `Take the payment that ${name(tx.data.counterpartyEntityId)} holds for us.${note(tx.data.description)}`;
		case 'processHtlcTimeouts':
			return 'Take back our payments that nobody claimed in time.';
		default:
			return null;
	}
};

const foundationWarning = 'Each batch of six or more fee-bearing operations may incur a Foundation fee from our reserve. The amount is unconfirmed for this vote.';

const reserve: Say = (tx, { here, money, name, payee, prepared }) => {
	switch (tx.type) {
		case 'r2c': {
			const { amount, counterpartyId, rebalanceFeeAmount, rebalanceFeeTokenId, receivingEntityId, tokenId } = tx.data;
			const owner = receivingEntityId ? `the account of ${payee(receivingEntityId)}` : 'our account';
			const fee = rebalanceFeeAmount ? ` Fee: ${money(rebalanceFeeTokenId ?? tokenId, rebalanceFeeAmount)}.` : '';
			return `Move ${money(tokenId, amount)} from our reserve on ${here} into ${owner} with ${name(counterpartyId)}.${fee}`;
		}
		case 'e2r': {
			const { amount, contractAddress, internalTokenId, targetEntityId } = tx.data;
			const what = internalTokenId === undefined ? `${amount} base units of the token ${contractAddress}` : money(internalTokenId, amount);
			return `Deposit ${what} from the wallet of the signer into ${targetEntityId ? `the reserve of ${payee(targetEntityId)}` : 'our reserve'} on ${here}.`;
		}
		case 'r2r':
			return `Send ${money(tx.data.tokenId, tx.data.amount)} from our reserve on ${here} to ${payee(tx.data.toEntityId)}.`;
		case 'r2e':
			return `Withdraw ${money(tx.data.tokenId, tx.data.amount)} from our reserve to the address ${outsideAddress(tx.data.receivingEntity)} on ${here}.`;
		case 'mintReserves':
			return `Create ${money(tx.data.tokenId, tx.data.amount)} of test money in our reserve on ${here}.`;
		case 'j_broadcast':
			return `Send the prepared transactions to ${here}${prepared ? `: ${prepared}` : ''}. ${foundationWarning}`;
		case 'j_rebroadcast':
			return `Send our last transaction to ${here} again${tx.data.gasBumpBps ? ` with a Jurisdiction fee that is ${percentOf(tx.data.gasBumpBps)} higher` : ''}.`;
		case 'j_abort_sent_batch': {
			const retry = tx.data.requeueToCurrent !== false
				? ` The wallet may send these operations again automatically. ${foundationWarning}`
				: '';
			return `Stop waiting for our last transaction on ${here}.${retry}${note(tx.data.reason)}`;
		}
		case 'j_clear_batch':
			return `Throw away the prepared transactions that were not sent${prepared ? `: ${prepared}` : ''}.`;
		default:
			return null;
	}
};

const account: Say = (tx, { here, money, name, payee }) => {
	switch (tx.type) {
		case 'openAccount': {
			const { creditAmount, targetEntityId, tokenId } = tx.data;
			return `Open an account with ${payee(targetEntityId)} on ${here}.${creditAmount ? ` It may owe us up to ${money(tokenId ?? 1, creditAmount)}.` : ''}`;
		}
		case 'extendCredit':
			return `Let ${name(tx.data.counterpartyEntityId)} owe us up to ${money(tx.data.tokenId, tx.data.amount)}.`;
		case 'requestCredit':
			return `Ask ${name(tx.data.counterpartyEntityId)} to let us owe it up to ${money(tx.data.tokenId, tx.data.amount)}.`;
		case 'setAccountCreditPolicy': {
			const { counterpartyEntityId, tokenHardLimits, usdCreditLimitMinor } = tx.data;
			const each = Object.entries(tokenHardLimits ?? {}).map(([tokenId, limit]) => money(Number(tokenId), limit));
			const all = usdCreditLimitMinor === null ? 'without a limit in dollars' : `up to ${formatUsdMinor(usdCreditLimitMinor)} in all tokens together`;
			return `Let ${name(counterpartyEntityId)} owe us ${all}.${each.length > 0 ? ` At most ${each.join(', ')}.` : ''}`;
		}
		case 'setRebalancePolicy': {
			const { counterpartyEntityId, hardLimit, maxAcceptableFee, r2cRequestSoftLimit, tokenId } = tx.data;
			return `Ask ${name(counterpartyEntityId)} for collateral when it owes us more than ${money(tokenId, r2cRequestSoftLimit)} without cover, and never go above ${money(tokenId, hardLimit)}. Fee: at most ${money(tokenId, maxAcceptableFee)} each time.`;
		}
		case 'requestCollateral': {
			const { amount, counterpartyEntityId, feeAmount, feeTokenId, tokenId } = tx.data;
			return `Ask ${name(counterpartyEntityId)} to cover ${money(tokenId, amount)} with collateral. Fee: ${money(feeTokenId ?? tokenId, feeAmount)}.`;
		}
		case 'prepareDispute':
		case 'disputeStart':
			return `Start a dispute with ${name(tx.data.counterpartyEntityId)}: ${here} closes this account and pays it out.${note(tx.data.description)}`;
		case 'disputeFinalize':
			return `Finish the dispute with ${name(tx.data.counterpartyEntityId)} on ${here}.${note(tx.data.description)}`;
		default:
			return null;
	}
};

const settlement: Say = (tx, words) => {
	const { here, money, name, terms } = words;
	switch (tx.type) {
		case 'settle_propose':
		case 'settle_update': {
			const { counterpartyEntityId, memo, ops } = tx.data;
			const next = tx.type === 'settle_propose' ? tx.data.continuation?.actions ?? [] : [];
			const after = next.map(({ type, ...data }) => ` Then: ${reserve({ type, data } as EntityTx, words)}`).join('');
			return `Propose to ${name(counterpartyEntityId)}: ${ops.map(op => describeSettlementOp(op, money, true)).join('; ')}.${after}${note(memo)}`;
		}
		case 'settle_approve':
			return `Agree to the settlement with ${name(tx.data.counterpartyEntityId)}: ${terms(tx.data.counterpartyEntityId, tx.data.workspaceHash)}.`;
		case 'settle_execute':
			return `Send the agreed settlement with ${name(tx.data.counterpartyEntityId)} to ${here}.`;
		case 'settle_reject':
			return `Refuse the settlement with ${name(tx.data.counterpartyEntityId)}.${note(tx.data.reason)}`;
		default:
			return null;
	}
};

/** Token ids belong to one network, so this wallet can name only the tokens of the company's own side. */
const crossOrder = ({ source, target }: CrossJurisdictionSwapRoute, { here, money, name, payee, stack }: DraftWords): string => {
	const side = ({ amount, jurisdiction, tokenId }: CrossJurisdictionSwapLeg): string =>
		jurisdiction === stack
			? `${money(tokenId, amount)} on ${here}`
			: `${amount} base units of token #${tokenId} on the other network`;
	return `Swap ${side(source)} for ${side(target)} or more through ${name(source.counterpartyEntityId)}. ${payee(target.counterpartyEntityId)} receives it.`;
};

const HOW_LONG = { 0: '', 1: ' What does not trade at once is cancelled.', 2: ' It trades whole at once or not at all.' } as const;

const swap: Say = (tx, words) => {
	const { money, name } = words;
	switch (tx.type) {
		case 'placeSwapOffer': {
			const { counterpartyEntityId, giveAmount, giveTokenId, maxFee, minNetReceive, priceTicks, timeInForce, wantAmount, wantTokenId } = tx.data;
			const price = priceTicks === undefined ? '' : ` Limit price: ${formatMoney(priceTicks, PRICE_DECIMALS, 4)}.`;
			return `Swap ${money(giveTokenId, giveAmount)} for ${money(wantTokenId, wantAmount)} or more with ${name(counterpartyEntityId)}.${price} Fee: at most ${money(wantTokenId, maxFee)}, so at least ${money(wantTokenId, minNetReceive)} arrives.${HOW_LONG[timeInForce ?? 0]}`;
		}
		case 'proposeCancelSwap':
			return `Cancel the swap order ${tx.data.offerId} with ${name(tx.data.counterpartyEntityId)}.`;
		case 'prepareCrossJurisdictionSwap':
		case 'registerCrossJurisdictionSwap':
			return crossOrder(tx.data.route, words);
		case 'requestCrossJurisdictionClear':
			return `Settle the swap order ${tx.data.orderId} as far as it is filled${tx.data.cancelRemainder ? ' and cancel the rest' : ''}.`;
		case 'crossJurisdictionFillNotice':
			return `Record what the swap order ${tx.data.orderId} has traded${tx.data.cancelRemainder ? ' and cancel the rest' : ''}.`;
		case 'crossPullClose':
			return `Close our half of the swap order ${tx.data.orderId}.`;
		case 'crossJurisdictionForceSiblingDispute':
			return `Start the dispute for our half of the swap order ${tx.data.routeId}.`;
		case 'admitCrossJurisdictionBookOrder':
			return `Let the swap order ${tx.data.orderId} trade in our order book.`;
		case 'removeCrossJurisdictionBookOrder':
			return `Take the swap order ${tx.data.orderId} out of our order book.`;
		case 'orderbookSweepCrossJurisdiction':
			return `Finish the closed swap order ${tx.data.orderId} in our order book.`;
		default:
			return null;
	}
};

const lending: Say = (tx, { money, name, token }) => {
	switch (tx.type) {
		case 'lendingOffer': {
			const { amount, hubEntityId, interestBps, termId, tokenId } = tx.data;
			return `Lend ${money(tokenId, amount)} to ${name(hubEntityId)}. Term: ${termLabel(termId)}. Interest: ${percentOf(interestBps)}.`;
		}
		case 'lendingBorrow': {
			const { amount, hubEntityId, maxInterestBps, termId, tokenId } = tx.data;
			return `Borrow ${money(tokenId, amount)} from ${name(hubEntityId)}. Term: ${termLabel(termId)}. Interest: at most ${percentOf(maxInterestBps)}.`;
		}
		case 'lendingRepay':
			return `Repay at most ${money(tx.data.tokenId, tx.data.amount)} of the loan ${tx.data.loanId} to ${name(tx.data.hubEntityId)}.`;
		case 'lendingClosePosition':
			return `Take our savings ${tx.data.positionId} back from ${name(tx.data.hubEntityId)}.`;
		case 'lendingApprove': {
			const { borrowerEntityId, expiresAt, maxPrincipal, termId, tokenId } = tx.data;
			return `Allow ${name(borrowerEntityId)} to borrow up to ${money(tokenId, maxPrincipal)} from us. Term: ${termLabel(termId)}. Valid until ${formatMoment(expiresAt)}.`;
		}
		case 'lendingSetTerms': {
			const { expiresAt, loanInterestBps, savingsInterestBps, termId, tokenId } = tx.data;
			return `Offer savings at ${percentOf(savingsInterestBps)} and loans at ${percentOf(loanInterestBps)} in ${token(tokenId)}. Term: ${termLabel(termId)}. Valid until ${formatMoment(expiresAt)}.`;
		}
		default:
			return null;
	}
};

type HubSettings = Extract<EntityTx, { type: 'setHubConfig' }>['data'];

const HUB_SETTINGS: Record<keyof HubSettings, string> = {
	termNoticePeriodSeconds: 'notice before new terms, in seconds',
	hubName: 'name of the hub',
	matchingStrategy: 'whose request is served first',
	policyVersion: 'version of the fees',
	routingFeePPM: 'payment fee, in millionths',
	baseFee: 'fixed payment fee, in base units',
	swapTakerFeeBps: 'swap fee, in hundredths of a percent',
	disputeAutoFinalizeMode: 'finish disputes by itself',
	minCollateralThreshold: 'smallest collateral, in base units',
	c2rWithdrawSoftLimit: 'collateral that stays in an account, in base units',
	rebalanceBaseFee: 'fixed fee for collateral, in base units',
	rebalanceLiquidityFeeBps: 'fee for collateral, in hundredths of a percent',
	rebalanceGasFee: 'Jurisdiction fee for collateral, in base units',
	rebalanceTimeoutMs: 'time to answer a request for collateral, in milliseconds',
};

const list = (values: object, label: (key: string) => string = key => key): string =>
	Object.entries(values)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${label(key)}: ${Array.isArray(value) ? value.join(', ') : String(value ?? 'none')}`)
		.join('; ');

const company: Say = (tx, { here, money, name, payee }) => {
	switch (tx.type) {
		case 'chatMessage':
			return `Write into our log: “${tx.data.message}”.`;
		case 'profile-update': {
			const { entityId: _, ...profile } = tx.data.profile;
			const { pinPublicAccount } = tx.data;
			return `Change our public profile. ${list(profile, key => (key === 'entityKind' ? 'kind' : key))}.${pinPublicAccount ? ` Everybody sees our account with ${name(pinPublicAccount)}.` : ''}`;
		}
		case 'setHubConfig':
			return `Change the settings of our hub. ${list(tx.data, key => HUB_SETTINGS[key as keyof HubSettings] ?? key)}.`;
		case 'initOrderbookExt':
			return `Open our order book “${tx.data.name}”. Smallest trade: ${money(tx.data.referenceTokenId, tx.data.minTradeSize)}. Shares of the fee, in hundredths of a percent: ${list(tx.data.spreadDistribution, key => key.replace('Bps', ''))}.`;
		case 'entityRegistryTransfer':
			return `Give ${tx.data.amount.toLocaleString('en-US')} of our shares with the number ${tx.data.tokenId} to ${payee(tx.data.to)}.`;
		case 'entityRegistryReleaseControlShares': {
			const { controlAmount, dividendAmount, purpose, recipientAddress } = tx.data;
			return `Release ${controlAmount.toLocaleString('en-US')} CONTROL and ${dividendAmount.toLocaleString('en-US')} DIVIDEND shares to the address ${recipientAddress} on ${here}. Purpose: “${purpose}”.`;
		}
		case 'entityRegistryCancelAction':
			return `Cancel our share transfer ${tx.data.actionHash} that waits for ${here}.`;
		case 'entityRegistryProposeControlBoard': {
			const { authority, board, targetEntityId } = tx.data;
			const total = board.validators.reduce((sum, seat) => sum + (board.shares[seat] ?? 0n), 0n);
			const seats = board.validators.map(seat => `${seat} (${board.shares[seat]})`).join(', ');
			return `${authority === 'board' ? 'Replace our board' : `With our shares, replace the board of ${payee(targetEntityId)}`}: ${seats}. Decisions need ${board.threshold} of ${total} votes.`;
		}
		case 'entityRegistryActivateBoard':
			return 'Complete the board replacement';
		case 'setObservers': {
			const { observers } = tx.data;
			return observers.length > 0 ? `The observers will be: ${observers.join(', ')}.` : 'There will be no observers.';
		}
		default:
			return null;
	}
};

const unusual = ({ type, data }: EntityTx): string =>
	`Unusual request, approve it only if you know why it is here: ${type} ${safeStringify(data)}`;

/** One text for every step, so that nobody approves a step unseen. */
export const describeDraft = (action: ProposalAction, words: DraftWords): string[] =>
	action.type === 'collective_message'
		? [action.data.message]
		: action.data.txs.map(tx =>
			payment(tx, words) ?? reserve(tx, words) ?? account(tx, words) ?? settlement(tx, words)
				?? swap(tx, words) ?? lending(tx, words) ?? company(tx, words) ?? unusual(tx));
