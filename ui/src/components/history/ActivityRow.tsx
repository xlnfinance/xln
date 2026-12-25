import { Icon, type IconName } from '../Icons';
import { Identicon } from '../Identicon';
import { formatAmount, formatClock, formatMoment, formatMoney, movementParty } from '../../runtime/format';
import { feeText } from '../../runtime/financial/prices';
import { networkTokenMeta, useNetworkTokens } from '../../runtime/financial/swap-assets/catalog';
import type { TokenMeta } from '../../runtime/token-meta';
import type { Movement } from '../../runtime/financial/movements';

/** A finished movement says so in a plain word; what still runs, waits for you or failed gets a badge. */
export const stateClass = (tone: Movement['tone']): string =>
  tone === 'settled' || tone === 'neutral' ? 'note' : tone === 'inflight' ? 'badge st-inflight' : 'badge';

/** Records of different kinds end in different words. A person reads one for all that is finished. */
export const stateWord = ({ tone, state }: Pick<Movement, 'tone' | 'state'>): string =>
  tone === 'settled' || state === 'committed' ? 'done' : state;

function movementIcon(movement: Movement): { icon: IconName; cls: string } {
  if (movement.kind === 'swap') return { icon: 'swap', cls: 'swap' };
  if (movement.kind === 'onchain' || movement.kind === 'settlement' || movement.kind === 'lending') return { icon: 'bank', cls: 'reserve' };
  if (movement.kind === 'account') return { icon: 'shield', cls: 'account' };
  if (movement.direction === 'in') return { icon: 'receive', cls: 'in' };
  return { icon: 'pay', cls: 'out' };
}

const SIGNED_KINDS = new Set<Movement['kind']>(['payment', 'lending', 'onchain']);

/** Rows round to cents; the receipt passes `exact` and shows every recorded digit. */
export function useMovementAmount(movement: Movement, exact = false): string | null {
  useNetworkTokens(movement.network);
  useNetworkTokens(movement.quoteNetwork);
  if (movement.amount === null || movement.tokenId === null) return null;
  const token = networkTokenMeta(movement.tokenId, movement.network);
  const quote = movement.quoteTokenId == null ? null : networkTokenMeta(movement.quoteTokenId, movement.quoteNetwork);
  // A figure in guessed decimals is worse than none, so the row waits for the token list of the other network.
  if ((movement.network || movement.quoteNetwork) && !(token.verified && (!quote || quote.verified))) return null;
  const text = (value: bigint, { decimals, symbol }: TokenMeta): string =>
    `${exact ? formatAmount(value, decimals, decimals) : formatMoney(value, decimals)} ${symbol}`;
  const moved = SIGNED_KINDS.has(movement.kind) && movement.tone === 'settled';
  const sign = moved && movement.direction === 'out' ? '−' : moved && movement.direction === 'in' ? '+' : '';
  const primary = `${sign}${text(movement.amount, token)}`;
  if (movement.kind !== 'swap' || movement.quoteAmount == null || !quote) return primary;
  return `${primary} → ${text(movement.quoteAmount, quote)}`;
}

/** The exchange writes its own bookkeeping into the payment reference. The row says what it means; the detail keeps the reference. */
const readableNote = (note: string): string =>
  note.startsWith('custody-withdrawal:')
    ? 'Withdrawal from the exchange'
    : note.startsWith('Custody invoice:')
      ? 'Deposit to the exchange'
      : note;

export function ActivityRow({
  movement,
  names,
  selected,
  byDay = false,
  testId = 'activity-row',
  onClick,
}: {
  movement: Movement;
  names: Map<string, string>;
  selected?: boolean;
  /** The day stands above the row, so the row itself says only the hour. */
  byDay?: boolean;
  testId?: string;
  onClick: () => void;
}) {
  const amount = useMovementAmount(movement);
  const { icon, cls } = movementIcon(movement);
  const party = movementParty(movement, names);
  // A credit limit or collateral figure is a setting, not money that moved: keep it out of the money column.
  const amountInline = movement.kind === 'account' || movement.kind === 'settlement';
  const time = movement.timestamp ? (byDay ? formatClock(movement.timestamp).slice(0, 5) : formatMoment(movement.timestamp)) : `frame #${movement.height}`;
  const detail = [
    party,
    readableNote(movement.note),
    movement.tone === 'failed' ? movement.detail : '',
    amountInline && amount ? amount : '',
    movement.fee ? (movement.fee.amount === 0n ? 'no fee' : `fee ${feeText(movement.fee.tokenId, movement.fee.amount)}`) : '',
  ].filter(Boolean).join(' · ');
  return (
    <div className={selected ? 'row sel' : 'row'} data-testid={testId}>
      <button type="button" className="rt" onClick={onClick}>
        <span className={`ev-ic ${cls}`}>
          <Icon name={icon} size={15} />
        </span>
        <span className="t">
          {movement.kind === 'payment' && movement.tone === 'failed'
            ? 'Payment failed'
            : movement.kind === 'payment' && movement.tone === 'inflight'
              ? 'Payment pending'
              : movement.title}
        </span>
        <span className={detail ? 'ap' : 'ap empty'}><span className="ap-time">{time}{detail ? ' · ' : ''}</span>{movement.counterpartyId ? <><Identicon id={movement.counterpartyId} size="line" /> </> : null}{detail}</span>
        <span className="aa num">{amount && !amountInline ? amount : ''}</span>
        <span className="as">
          <span className={stateClass(movement.tone)}>{stateWord(movement)}</span>
        </span>
        <span className="ad num">{time}</span>
      </button>
    </div>
  );
}

/** Column captions for a table of ActivityRow; hidden where rows fold to two lines. */
export function ActivityHead() {
  return (
    <div className="dtable-head" aria-hidden>
      <span className="ht">Description</span>
      <span className="hp">Counterparty</span>
      <span className="ha">Amount</span>
      <span className="hs">Status</span>
      <span className="hd">Date</span>
    </div>
  );
}
