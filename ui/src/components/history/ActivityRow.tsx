import { Icon, type IconName } from '../Icons';
import { formatAmount, formatMoney, shortId } from '../../runtime/format';
import { feeText } from '../../runtime/financial/prices';
import { getTokenMeta } from '../../runtime/token-meta';
import { displayEntityName } from '../../runtime/views';
import type { Movement } from '../../runtime/financial/movements';
export const TONE_CLASS: Record<Movement['tone'], string> = {
  settled: 'st-settled',
  inflight: 'st-inflight',
  pending: 'st-pending',
  failed: 'st-dispute',
  neutral: 'st-neutral',
};

function movementIcon(movement: Movement): { icon: IconName; cls: string } {
  if (movement.kind === 'swap') return { icon: 'swap', cls: 'swap' };
  if (movement.kind === 'onchain' || movement.kind === 'settlement' || movement.kind === 'lending') return { icon: 'bank', cls: 'reserve' };
  if (movement.kind === 'account') return { icon: 'shield', cls: 'account' };
  if (movement.direction === 'in') return { icon: 'receive', cls: 'in' };
  return { icon: 'pay', cls: 'out' };
}

const SIGNED_KINDS = new Set<Movement['kind']>(['payment', 'lending', 'onchain']);

/** Rows round to cents; the receipt passes `exact` and shows every recorded digit. */
export function formatMovementAmount(movement: Movement, exact = false): string | null {
  if (movement.amount === null || movement.tokenId === null) return null;
  const text = (tokenId: number, value: bigint): string => {
    const { decimals, symbol } = getTokenMeta(tokenId);
    return `${exact ? formatAmount(value, decimals, decimals) : formatMoney(value, decimals)} ${symbol}`;
  };
  const moved = SIGNED_KINDS.has(movement.kind) && movement.tone === 'settled';
  const sign = moved && movement.direction === 'out' ? '−' : moved && movement.direction === 'in' ? '+' : '';
  const primary = `${movement.atMost ? 'up to ' : sign}${text(movement.tokenId, movement.amount)}`;
  if (movement.kind !== 'swap' || movement.quoteAmount == null || movement.quoteTokenId == null) return primary;
  return `${primary} → ${text(movement.quoteTokenId, movement.quoteAmount)}`;
}

/** "To Meridian Desk · 0x478e…d199" / "From Hub One · 0x63e5…0d64" / "Hub One". */
export function movementParty(movement: Movement, names: Map<string, string>): string {
  if (movement.address) return `To ${shortId(movement.address)}`;
  if (!movement.counterpartyId) return '';
  const name = displayEntityName(names, movement.counterpartyId);
  if (movement.kind !== 'payment') return name;
  // A name is the other side's own public label, so the id the person pasted goes beside it. Without a name the label already is that id.
  const party = name === displayEntityName(new Map(), movement.counterpartyId) ? name : `${name} · ${shortId(movement.counterpartyId)}`;
  if (movement.direction === 'in') return `From ${party}`;
  return `${movement.hopOnly ? 'Through' : 'To'} ${party}`;
}

/** The exchange writes its own bookkeeping into the payment reference. The row says what it means; the detail keeps the reference. */
const readableNote = (note: string): string =>
  note.startsWith('custody-withdrawal:')
    ? 'Withdrawal from the exchange'
    : note.startsWith('Custody invoice:')
      ? 'Deposit to the exchange'
      : note;

/** "14:05" today, "Oct 1, 14:05" before. */
function movementTime(movement: Movement): string {
  if (!movement.timestamp) return `frame #${movement.height}`;
  const at = new Date(movement.timestamp);
  const time = at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (at.toDateString() === new Date().toDateString()) return time;
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

export function ActivityRow({
  movement,
  names,
  first,
  selected,
  onClick,
}: {
  movement: Movement;
  names: Map<string, string>;
  first: boolean;
  selected?: boolean;
  onClick?: () => void;
}) {
  const amount = formatMovementAmount(movement);
  const { icon, cls } = movementIcon(movement);
  const party = movementParty(movement, names);
  // A credit limit or collateral figure is a setting, not money that moved: keep it out of the money column.
  const amountInline = movement.kind === 'account' || movement.kind === 'settlement';
  const time = movementTime(movement);
  const detail = [
    party,
    readableNote(movement.note),
    movement.tone === 'failed' ? movement.detail : '',
    amountInline && amount ? amount : '',
    movement.fee ? (movement.fee.amount === 0n ? 'no fee' : `fee ${feeText(movement.fee.tokenId, movement.fee.amount)}`) : '',
  ].filter(Boolean).join(' · ');
  const Tag = onClick ? 'button' : 'span';
  return (
    <div
      className={`row${onClick ? ' tappable' : ''}${selected ? ' sel' : ''}${first ? ' first' : ''}`}
      data-testid="activity-row"
    >
      <Tag
        {...(onClick ? { type: 'button' as const, onClick } : {})}
        className="rt"
        style={{ width: '100%', textAlign: 'left' }}
      >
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
        <span className={detail ? 'ap' : 'ap empty'}><span className="ap-time">{time}{detail ? ' · ' : ''}</span>{detail}</span>
        <span className="aa num">{amount && !amountInline ? amount : ''}</span>
        <span className="as">
          <span className={`state ${TONE_CLASS[movement.tone]}`}>{movement.state}</span>
        </span>
        <span className="ad num">{time}</span>
      </Tag>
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
