import type { CommandOutcomeEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { refusalSentence } from '@xln/frontend/lib/utils/ui/walletError';

const PAYMENT = 'Payment was not sent';
const ORDER = 'Order was not placed';
const CANCEL = 'Order was not cancelled';
const CREDIT = 'Credit limit was not changed';
const COLLATERAL = 'Collateral was not requested';
const SAVINGS = 'Money was not saved';
const LOAN = 'Loan was not requested';
const REPAYMENT = 'Repayment was not sent';
const CLOSE_SAVINGS = 'Savings were not closed';
const MOVE = 'Money was not moved';

/** One command has two names: the Entity knows what the person signed, the Account what the hub was to sign. */
const REFUSED_COMMANDS: Record<string, string> = {
  directPayment: PAYMENT,
  htlcPayment: PAYMENT,
  placeSwapOffer: ORDER,
  swap_offer: ORDER,
  prepareCrossJurisdictionSwap: ORDER,
  cross_pull_lock: ORDER,
  proposeCancelSwap: CANCEL,
  swap_cancel_request: CANCEL,
  requestCrossJurisdictionClear: CANCEL,
  openAccount: 'Account was not opened',
  extendCredit: CREDIT,
  set_credit_limit: CREDIT,
  setAccountCreditPolicy: CREDIT,
  requestCredit: 'Credit was not requested',
  credit_request: 'Credit was not requested',
  requestCollateral: COLLATERAL,
  request_collateral: COLLATERAL,
  lendingOffer: SAVINGS,
  lending_fund: SAVINGS,
  lendingBorrow: LOAN,
  lending_borrow_request: LOAN,
  lendingRepay: REPAYMENT,
  lending_repay: REPAYMENT,
  lendingClosePosition: CLOSE_SAVINGS,
  lending_close_request: CLOSE_SAVINGS,
  settle_propose: MOVE,
  settle_update: MOVE,
  settle_approve: MOVE,
  settle_execute: MOVE,
  settle_transition: MOVE,
  e2r: MOVE,
  r2c: MOVE,
  r2r: MOVE,
  r2e: MOVE,
  j_broadcast: 'Transaction was not sent to the network',
  j_rebroadcast: 'Transaction was not sent to the network',
  j_clear_batch: 'The waiting moves were not cleared',
  j_abort_sent_batch: 'The waiting moves were not cleared',
  prepareDispute: 'Dispute was not started',
  disputeStart: 'Dispute was not started',
  disputeFinalize: 'Dispute was not finished',
  propose: 'Your board did not agree',
};

/** Work that the engine queues by itself. Nobody waits for it, so its refusal is a log line and not a notice. */
const AUTOMATIC = new Set([
  'add_delta', 'cross_pull_close', 'htlc_resolve', 'j_event_claim', 'lending_close_payout', 'lending_rate',
  'proposeAccountsNow', 'rebalance_policy', 'rebalance_refund', 'setRebalancePolicy', 'swap_resolve',
]);

export const refusedTitle = (txType: string): string | null =>
  AUTOMATIC.has(txType) ? null : (REFUSED_COMMANDS[txType] ?? 'A command was refused');

/** The engine writes a code or a sentence; a bare code is for Activity, where a person can copy it. */
const refusalText = (reason: string): string =>
  refusalSentence(reason) ?? 'Your money stays where it was. The exact reason is in Activity.';

export const recordedReason = (reason: string): string =>
  refusalSentence(reason) ?? `Your money stays where it was. Reason: ${reason}`;

const CLOSE_REASONS: ReadonlyArray<readonly [code: string, sentence: string]> = [
  ['counterparty-capacity', 'The hub could not pay the bought amount into this account.'],
  ['STP', 'It would have traded with your own other order.'],
  ['postOnly would cross', 'It would have traded at once, and you asked for an order that waits.'],
  ['FOK cannot fill entirely', 'The book could not fill all of it at your price.'],
  ['no fill', 'Nobody offered your price at that moment.'],
  ['fee-authorization-exceeded', 'The hub fee would have been higher than you allowed.'],
  ['book-full', 'The order book of this hub is full. Try again later.'],
  ['outside-anchor-band', 'Its price is too far from the market.'],
  ['below-minTradeSize', 'It is smaller than this hub trades.'],
  ['lot-misaligned', 'Its amount does not fit the steps of this market.'],
  ['decimals-mismatch', 'This hub counts one of the two tokens differently.'],
];

/** The hub signs a short code with every order it closes. */
export const closeReasonText = (reason: string | undefined): string =>
  CLOSE_REASONS.find(([code]) => reason?.includes(code))?.[1]
    ?? (reason ? `The hub gave this reason: ${reason}.` : 'The hub gave no reason.');

export const cancelledByOwner = (reason: string | undefined): boolean => reason === 'cancel_request';

/** One order has one notice on screen: what happens to it later takes the place of what was said before. */
export const orderNoticeKey = (orderId: unknown): string => `order:${String(orderId)}`;

type OutcomeNotice = { text: string; kind: 'info' | 'danger'; key: string };

type Money = (tokenId: unknown, amount: unknown) => string;

const isZero = (amount: unknown): boolean => String(amount) === '0';

const orderNotice = ({ name, data }: CommandOutcomeEvent, money: Money): OutcomeNotice | null => {
  // A hub reads the same events for the orders of its users.
  if (data['makerEntityId'] !== data['entityId']) return null;
  const key = orderNoticeKey(data['offerId']);
  const reason = typeof data['reason'] === 'string' ? data['reason'] : undefined;
  const left = isZero(data['remainingGiveAmount']) ? '' : money(data['giveTokenId'], data['remainingGiveAmount']);
  if (name === 'SwapClosed') {
    const freed = left ? ` ${left} is free again.` : '';
    return cancelledByOwner(reason)
      ? { key, kind: 'info', text: `Order cancelled.${freed}` }
      : { key, kind: 'danger', text: `The hub closed your order without a trade. ${closeReasonText(reason)}${freed}` };
  }
  const bought = BigInt(String(data['wantAmount'])) - BigInt(String(data['feeAmount']));
  const rest = !left ? '' : data['closed'] === true ? ` The other ${left} is free again.` : ` ${left} is still in the order.`;
  return {
    key,
    kind: 'info',
    text: `Order filled: ${money(data['giveTokenId'], data['giveAmount'])} → ${money(data['wantTokenId'], bought)}.${rest}`,
  };
};

const crossNotice = ({ data }: CommandOutcomeEvent, money: Money): OutcomeNotice => {
  const paid = data['leg'] === 'source';
  const hasBothLegs =
    data['sourceTokenId'] !== undefined &&
    data['sourceAmount'] !== undefined &&
    data['targetTokenId'] !== undefined &&
    data['targetAmount'] !== undefined &&
    !isZero(data['sourceAmount']) &&
    !isZero(data['targetAmount']);
  const text = isZero(data['targetAmount'])
    ? 'Order across Jurisdictions closed without a trade. The money in it is free again.'
    : hasBothLegs
      ? `Swapped ${money(data['sourceTokenId'], data['sourceAmount'])} for ${money(data['targetTokenId'], data['targetAmount'])} across Jurisdictions.`
      : paid
        ? `Swap across Jurisdictions finished. You paid ${money(data['sourceTokenId'], data['sourceAmount'])} here. What you bought is in your Account on the other Jurisdiction.`
        : `Swap across Jurisdictions finished. You received ${money(data['targetTokenId'], data['targetAmount'])} here.`;
  return { key: orderNoticeKey(data['orderId']), kind: 'info', text };
};

/** One notice for each command that ended, or null when nobody waits for it. */
export function outcomeNotice(
  event: CommandOutcomeEvent,
  tokenText: (tokenId: number, amount: bigint) => string,
): OutcomeNotice | null {
  const { data, name, height } = event;
  const money: Money = (tokenId, amount) => tokenText(Number(tokenId), BigInt(String(amount)));
  const reason = String(data['reason'] ?? '');
  switch (name) {
    case 'PaymentSent':
      return {
        key: `sent:${height}:${String(data['targetEntityId'])}`,
        kind: 'info',
        text: `Payment sent: ${money(data['tokenId'], data['amount'])}.`,
      };
    case 'PaymentFailed':
      return {
        key: `failed:${height}:${String(data['targetEntityId'])}`,
        kind: 'danger',
        text: `Payment of ${money(data['tokenId'], data['amount'])} was not sent. ${refusalText(reason)}`,
      };
    case 'CommandRefused': {
      const title = refusedTitle(String(data['txType'] ?? ''));
      // The transactions of one command are refused together, and the last one is what the person asked for.
      return title === null
        ? null
        : { key: `refused:${height}:${reason}`, kind: 'danger', text: `${title}. ${refusalText(reason)}` };
    }
    case 'CrossSwapClosed':
      return crossNotice(event, money);
    case 'SwapFilled':
    case 'SwapClosed':
      return orderNotice(event, money);
  }
}
