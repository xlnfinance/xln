import { accountInputProposal } from '../../account/consensus/flush';
import type { AccountTx } from '../../types/account';
import type { RoutedEntityInput, RuntimeRefusal, RuntimeReplica } from '../types';

const HOUR_MS = 3_600_000;
const HOURS_PER_DAY = 24;
const RECENT_ANSWERS = 10_000;

/** Only these words leave the hub. The text behind a reason can hold a price or the id of an order. */
const WHY: ReadonlyMap<string, string> = new Map([
  ['next_hop_offline', 'The receiver or the next hub was offline'],
  ['next_hop_account_missing', 'The hub has no account with the receiver or the next hub'],
  ['next_hop_busy', 'The account with the receiver or the next hub was busy'],
  ['insufficient_capacity', 'The account with the receiver or the next hub had no room for the amount'],
  ['forward_failed', 'The account with the receiver or the next hub did not take it'],
  ['downstream_error', 'The receiver or the next hub refused it'],
  ['fee_below_policy', 'The fee was lower than the hub asks'],
  ['deadline_unsafe', 'Too little time was left to finish it safely'],
  ['timeout', 'No answer came in time'],
  ['hashlock_already_active', 'The same payment was already under way'],
  ['ciphertext_invalid', 'The hub could not read the payment instructions'],
  ['decrypt_failed', 'The hub could not read the payment instructions'],
  ['no fill', 'No order on the other side matched the price'],
  ['FOK cannot fill entirely', 'It could not be filled completely at once'],
  ['outside-anchor-band', 'The price was too far from the market'],
  ['counterparty-capacity', 'An account in the trade had no room for it'],
  ['STP', 'It would have traded with an order of the same owner'],
  ['book-full', 'The order book was full'],
  ['below-minTradeSize', 'The order was smaller than the minimum'],
  ['lot-misaligned', 'The amount did not fit the trading step'],
  ['quote-lot-misaligned', 'The amount did not fit the trading step'],
]);

type Answer = { what: RuntimeRefusal['what']; id: string; reason?: string | undefined };

const readAnswer = (tx: AccountTx): Answer | undefined => {
  if (tx.type === 'htlc_resolve' && tx.data.outcome === 'error') {
    return { what: 'payment', id: tx.data.lockId, reason: tx.data.reason };
  }
  // An order that its owner took back is closed by the same transaction.
  if (tx.type === 'swap_resolve' && tx.data.cancelRemainder && tx.data.giveAmount === 0n &&
      tx.data.comment !== 'cancel_request') {
    return { what: 'swap', id: tx.data.offerId, reason: tx.data.comment };
  }
  return undefined;
};

const countAnswer = (env: RuntimeReplica, key: string, { what, reason = '' }: Answer): void => {
  const infrastructure = env.infrastructure ?? (env.infrastructure = {});
  const log = infrastructure.refusals ?? (infrastructure.refusals = { rows: [], recent: new Set() });
  // A frame that lost against a simultaneous frame of the peer sends its answers once more.
  if (log.recent.has(key)) return;
  log.recent.add(key);
  for (const oldest of log.recent) {
    if (log.recent.size <= RECENT_ANSWERS) break;
    log.recent.delete(oldest);
  }
  const [category = ''] = reason.replace('post-only-reject:', '').split(/[:,]/);
  const why = WHY.get(category) ?? 'Another reason';
  const hour = Math.floor(env.state.timestamp / HOUR_MS);
  const row = log.rows.find(known => known.hour === hour && known.what === what && known.why === why);
  if (row) row.count += 1;
  else log.rows = [...log.rows.filter(known => known.hour > hour - HOURS_PER_DAY), { hour, what, why, count: 1 }];
};

/** Counts the payments and orders that a committed frame gave back to their senders. */
export const recordCommittedRefusals = (env: RuntimeReplica, outbox: readonly RoutedEntityInput[]): void => {
  for (const { entityTxs = [] } of outbox) {
    for (const tx of entityTxs) {
      if (tx.type !== 'accountInput') continue;
      for (const accountTx of accountInputProposal(tx.data)?.frame.accountTxs ?? []) {
        const answer = readAnswer(accountTx);
        if (answer) countAnswer(env, `${tx.data.fromEntityId}:${tx.data.toEntityId}:${answer.id}`, answer);
      }
    }
  }
};

/** Refusals of the last 24 hours, or since the process started, the most frequent reason first. */
export const readRefusals = (env: RuntimeReplica, nowMs: number): RuntimeRefusal[] => {
  const oldestHour = Math.floor(nowMs / HOUR_MS) - HOURS_PER_DAY;
  const totals = new Map<string, RuntimeRefusal>();
  for (const { hour, what, why, count } of env.infrastructure?.refusals?.rows ?? []) {
    if (hour <= oldestHour) continue;
    const key = `${what}:${why}`;
    totals.set(key, { what, why, count: count + (totals.get(key)?.count ?? 0) });
  }
  return [...totals.values()].sort((left, right) => right.count - left.count);
};
