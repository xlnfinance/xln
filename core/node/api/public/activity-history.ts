import { isRebalancePolicyMemo } from '../../../extensions/rebalance/policy';
import { unwrittenPaymentNote } from '../../../protocol/payments/delivery';
import { compareStableText } from '../../../protocol/serialization';
import type { FrameLogEntry } from '../../../types/logging';
import type {
  ActivityDirection,
  ActivityKind,
  ActivityType,
  PersistedActivityJournal,
  RuntimeActivityEvent,
  RuntimeActivityFilters,
} from '../../storage/views/activity-types';

type RawRecord = Record<string, unknown>;

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/;

const normalizeId = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

const shortId = (value: unknown): string => {
  const normalized = normalizeId(value);
  return normalized.length >= 10 ? `${normalized.slice(0, 6)}...${normalized.slice(-4)}` : 'unknown';
};

/** Words one person wrote to another; the fee terms a hub puts in the same field are not a message. */
const personNote = (value: unknown): { note?: string } =>
  typeof value === 'string' && value && !isRebalancePolicyMemo(value) ? { note: value } : {};

const bigintText = (value: unknown): string | undefined => {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value).toString();
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    const record = value as RawRecord;
    if (record['__xlnType'] === 'BigInt' && typeof record['value'] === 'string') return record['value'];
  }
  return undefined;
};

const numberValue = (value: unknown): number | undefined => {
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
};

const textValue = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;

const recordValue = (value: unknown): RawRecord =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RawRecord : {};

const stringIncludesEntity = (value: unknown, entityId: string): boolean =>
  typeof value === 'string' && value.toLowerCase() === entityId;

const payloadMentionsEntity = (value: unknown, entityId: string, depth = 0): boolean => {
  if (!entityId || depth > 8 || value === null || value === undefined) return false;
  if (stringIncludesEntity(value, entityId)) return true;
  if (Array.isArray(value)) return value.some((item) => payloadMentionsEntity(item, entityId, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.values(value as RawRecord).some((item) => payloadMentionsEntity(item, entityId, depth + 1));
};

const routeCounterparty = (route: unknown, entityId: string, recordedCounterparty: unknown): string | undefined => {
  if (Array.isArray(route)) {
    const normalizedRoute = route.map(normalizeId).filter(Boolean);
    const index = normalizedRoute.indexOf(entityId);
    if (index >= 0) return normalizedRoute[index + 1] ?? normalizedRoute[index - 1] ?? normalizeId(recordedCounterparty) ?? undefined;
  }
  const normalizedCounterparty = normalizeId(recordedCounterparty);
  return normalizedCounterparty || undefined;
};

const inferDirection = (sourceEntityId: string, targetEntityId: string, viewedEntityId: string): ActivityDirection => {
  if (!viewedEntityId) return 'neutral';
  if (sourceEntityId === viewedEntityId && targetEntityId !== viewedEntityId) return 'out';
  if (targetEntityId === viewedEntityId && sourceEntityId !== viewedEntityId) return 'in';
  return 'neutral';
};

const normalizeKind = (eventName: string, category?: string): ActivityKind => {
  const key = `${eventName} ${category ?? ''}`.toLowerCase();
  if (key.includes('jevent') || key.includes('j_event') || key.includes('jbatch') || key.includes('settled') || key.includes('evm')) {
    return 'onchain';
  }
  return 'offchain';
};

const normalizeType = (eventName: string): ActivityType => {
  const key = eventName.toLowerCase();
  if (key.includes('cross') && key.includes('swap')) return 'cross_swap';
  if (key.includes('swap')) return 'swap';
  if (key.includes('payment')) return 'payment';
  if (key.includes('htlc')) return 'htlc';
  if (key.includes('settle')) return 'settlement';
  if (key.includes('account')) return 'account';
  if (key.includes('jbatch') || key.includes('j_batch')) return 'j_batch';
  if (key.includes('jevent') || key.includes('j_event')) return 'j_event';
  if (key.includes('error') || key.includes('failed')) return 'error';
  return 'system';
};

const eventMatchesFilters = (event: RuntimeActivityEvent, filters: RuntimeActivityFilters): boolean => {
  const entityId = normalizeId(filters.entityId);
  if (entityId && ENTITY_ID_RE.test(entityId)) {
    const directlyMatches =
      normalizeId(event.entityId) === entityId ||
      normalizeId(event.counterpartyId) === entityId;
    if (!directlyMatches) return false;
  }
  if (filters.kind && filters.kind !== 'all' && event.kind !== filters.kind) return false;
  const types = (filters.types ?? []).map((item) => item.trim()).filter(Boolean);
  if (types.length > 0) {
    const rawType = event.rawType.toLowerCase();
    const matchesType =
      types.includes(event.type) ||
      types.includes(event.rawType) ||
      types.some((type) => type.toLowerCase() === 'htlc' && rawType.includes('htlc'));
    if (!matchesType) return false;
  }
  if (Number.isFinite(filters.fromTimestamp) && event.timestamp < Number(filters.fromTimestamp)) return false;
  if (Number.isFinite(filters.toTimestamp) && event.timestamp > Number(filters.toTimestamp)) return false;
  const query = String(filters.query || '').trim().toLowerCase();
  if (query) {
    const haystack = [
      event.title,
      event.subtitle,
      event.status,
      event.entityId,
      event.counterpartyId,
      event.amount,
      event.orderId,
      event.hash,
      event.note,
      event.txHash,
      event.rawType,
    ].join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
};

const runtimeActivityDedupeKey = (event: RuntimeActivityEvent): string => {
  const rawType = String(event.rawType || '');
  if (event.source === 'runtime_log' && rawType.startsWith('Htlc') && event.hash) {
    return [
      event.runtimeId ?? '',
      event.source,
      rawType,
      event.entityId ?? '',
      event.counterpartyId ?? '',
      event.direction,
      event.hash,
      event.amount ?? '',
      event.tokenId ?? '',
    ].join('|');
  }
  return event.id;
};

export const dedupeRuntimeActivityEvents = (input: RuntimeActivityEvent[]): RuntimeActivityEvent[] => {
  const byKey = new Map<string, RuntimeActivityEvent>();
  for (const event of input) {
    const key = runtimeActivityDedupeKey(event);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, event);
      continue;
    }

    const eventHappenedEarlier =
      event.timestamp < existing.timestamp ||
      (event.timestamp === existing.timestamp && event.height < existing.height);
    if (eventHappenedEarlier) byKey.set(key, event);
  }

  return Array.from(byKey.values()).sort((left, right) =>
    right.timestamp - left.timestamp ||
    right.height - left.height ||
    compareStableText(right.id, left.id)
  );
};

const makeEvent = (
  journal: PersistedActivityJournal,
  index: number,
  event: Omit<RuntimeActivityEvent, 'id' | 'height' | 'timestamp'>,
): RuntimeActivityEvent => ({
  id: `r${journal.height}:${event.source}:${index}:${event.rawType}`,
  height: journal.height,
  timestamp: journal.timestamp,
  ...event,
});

const eventFromDirectPayment = (
  journal: PersistedActivityJournal,
  index: number,
  inputEntityId: string,
  data: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent => {
  const targetEntityId = normalizeId(data['targetEntityId']);
  const counterpartyId = routeCounterparty(data['route'], viewedEntityId, targetEntityId);
  const direction = inferDirection(inputEntityId, targetEntityId, viewedEntityId);
  const title = direction === 'in' ? 'Payment received' : direction === 'out' ? 'Payment sent' : 'Payment routed';
  return makeEvent(journal, index, {
    kind: 'offchain',
    type: 'payment',
    source: 'runtime_input',
    direction,
    title,
    subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'} ${direction === 'in' ? `from ${shortId(inputEntityId)}` : `to ${shortId(targetEntityId)}`}`,
    status: 'queued',
    entityId: viewedEntityId || inputEntityId,
    ...(counterpartyId ? { counterpartyId } : {}),
    ...(direction === 'out' ? { recipientId: targetEntityId } : {}),
    tokenId: numberValue(data['tokenId']),
    amount: bigintText(data['amount']),
    rawType: 'directPayment',
  });
};

const eventFromSwap = (
  journal: PersistedActivityJournal,
  index: number,
  inputEntityId: string,
  txType: string,
  data: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent => {
  const orderId = String(data['offerId'] || '').trim();
  const counterpartyId = normalizeId(data['counterpartyEntityId']);
  const action =
    txType === 'placeSwapOffer'
      ? 'placed'
      : txType === 'swap_resolve'
        ? BigInt(bigintText(data['giveAmount']) ?? 0) > 0n
          ? 'filled'
          : 'closed'
        : 'cancel requested';
  const closed = action === 'closed';
  const gross = closed ? undefined : bigintText(data['wantAmount']);
  const fee = txType === 'swap_resolve' ? BigInt(bigintText(data['feeAmount']) ?? 0) : 0n;
  return makeEvent(journal, index, {
    kind: 'offchain',
    type: 'swap',
    source: 'runtime_input',
    direction: viewedEntityId && viewedEntityId === inputEntityId ? 'out' : 'neutral',
    title: `Swap ${action}`,
    subtitle: txType === 'placeSwapOffer'
      ? `${bigintText(data['giveAmount']) ?? '?'} token ${numberValue(data['giveTokenId']) ?? '?'} for ${bigintText(data['wantAmount']) ?? '?'} token ${numberValue(data['wantTokenId']) ?? '?'}`
      : `Order ${orderId ? orderId.slice(0, 10) : 'unknown'} ${action}`,
    status: action,
    entityId: viewedEntityId || inputEntityId,
    ...(counterpartyId ? { counterpartyId } : {}),
    tokenId: numberValue(data['giveTokenId']),
    // A close without a fill moved nothing, so it names what is free again.
    amount: bigintText(data[closed ? 'expectedRestingGiveAmount' : 'giveAmount']),
    quoteTokenId: numberValue(data['wantTokenId']),
    // What the maker actually received: settlement takes the hub fee out of the want token.
    quoteAmount: fee > 0n && gross !== undefined ? (BigInt(gross) - fee).toString() : gross,
    ...(fee > 0n ? { feeTokenId: numberValue(data['wantTokenId']), feeAmount: fee.toString() } : {}),
    ...(orderId ? { orderId } : {}),
    ...(typeof data['comment'] === 'string' ? { reason: data['comment'] } : {}),
    rawType: txType,
  });
};

const eventFromCrossJurisdiction = (
  journal: PersistedActivityJournal,
  index: number,
  inputEntityId: string,
  txType: string,
  data: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent => {
  const route = recordValue(data['route']);
  const orderId = String(route['orderId'] || data['orderId'] || '').trim();
  const source = recordValue(route['source']);
  const target = recordValue(route['target']);
  const status = String(route['status'] || txType.replace(/CrossJurisdictionSwap$/, '') || 'updated');
  const sourceEntityId = normalizeId(source['entityId']);
  const targetEntityId = normalizeId(target['entityId']);
  const direction = inferDirection(sourceEntityId || inputEntityId, targetEntityId, viewedEntityId);
  return makeEvent(journal, index, {
    kind: 'offchain',
    type: 'cross_swap',
    source: 'runtime_input',
    direction,
    title: `Cross-j swap ${status}`,
    subtitle: `Order ${orderId ? orderId.slice(0, 10) : 'unknown'} moved through ${txType}`,
    status,
    entityId: viewedEntityId || inputEntityId,
    counterpartyId: direction === 'out' ? targetEntityId : sourceEntityId || undefined,
    tokenId: numberValue(source['tokenId']),
    amount: bigintText(source['amount']),
    network: textValue(source['jurisdiction']),
    quoteTokenId: numberValue(target['tokenId']),
    quoteAmount: bigintText(target['amount']),
    quoteNetwork: textValue(target['jurisdiction']),
    ...(orderId ? { orderId } : {}),
    rawType: txType,
  });
};

const LENDING_TITLES: Record<string, { title: string; direction: ActivityDirection }> = {
  lending_fund: { title: 'Saved', direction: 'out' },
  lending_close_payout: { title: 'Savings returned', direction: 'in' },
  lending_disburse: { title: 'Borrowed', direction: 'in' },
  lending_repay: { title: 'Repaid', direction: 'out' },
};

/** The saver or the borrower reads what the committed frame moved, not the limit that its transaction names. */
const eventFromLending = (
  journal: PersistedActivityJournal,
  index: number,
  data: RawRecord,
  entityId: string,
): RuntimeActivityEvent | null => {
  const txType = String(data['txType']);
  const entry = LENDING_TITLES[txType];
  if (!entry) return null;
  return makeEvent(journal, index, {
    kind: 'offchain',
    type: 'lending',
    source: 'runtime_log',
    direction: entry.direction,
    title: entry.title,
    subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
    status: 'committed',
    entityId,
    counterpartyId: normalizeId(data['counterpartyId']),
    tokenId: numberValue(data['tokenId']),
    amount: bigintText(data['amount']),
    orderId: String(data['orderId'] ?? ''),
    rawType: txType,
  });
};

type ReserveMove = { title: string; direction: ActivityDirection; party: string };

/** Moves the owner signs into a chain batch: only the signed transaction names the amount and the destination. */
const RESERVE_MOVES: Record<string, ReserveMove> = {
  e2r: { title: 'Deposited', direction: 'in', party: 'targetEntityId' },
  r2c: { title: 'Moved to account', direction: 'neutral', party: 'counterpartyId' },
  r2r: { title: 'Sent from reserve', direction: 'out', party: 'toEntityId' },
  r2e: { title: 'Withdrew', direction: 'out', party: 'receivingEntity' },
};

/** The same two moves can put the money into the hands of another person. */
const GIFT_MOVES: Record<string, ReserveMove> = {
  e2r: { title: 'Sent from your address', direction: 'out', party: 'targetEntityId' },
  r2c: { title: 'Sent from reserve', direction: 'out', party: 'receivingEntityId' },
};

const eventFromBatchTx = (
  journal: PersistedActivityJournal,
  index: number,
  txType: string,
  data: RawRecord,
  entityId: string,
  viewedEntityId: string,
): RuntimeActivityEvent | null => {
  if (viewedEntityId && viewedEntityId !== entityId) return null;
  const base = { kind: 'onchain' as const, type: 'j_batch' as const, source: 'runtime_input' as const, entityId, rawType: txType };
  if (txType === 'j_clear_batch' || txType === 'j_abort_sent_batch') {
    const requeued = data['requeueToCurrent'] === true;
    return makeEvent(journal, index, {
      ...base, direction: 'neutral', title: requeued ? 'Batch requeued' : 'Batch cleared',
      subtitle: String(data['reason'] ?? ''), status: requeued ? 'requeued' : 'cleared',
    });
  }
  const gift = GIFT_MOVES[txType];
  const receiver = gift ? normalizeId(data[gift.party]) : '';
  const move = gift && receiver && receiver !== entityId ? gift : RESERVE_MOVES[txType];
  if (!move) return null;
  const counterpartyId = normalizeId(data[move.party]);
  return makeEvent(journal, index, {
    ...base,
    direction: move.direction,
    title: move.title,
    subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId'] ?? data['internalTokenId']) ?? '?'}`,
    status: 'queued',
    ...(counterpartyId ? { counterpartyId } : {}),
    tokenId: numberValue(data['tokenId'] ?? data['internalTokenId']),
    amount: bigintText(data['amount']),
  });
};

/** What the chain did for this Entity without a chain command of its own: money that came, and collateral that the hub locks. */
const CHAIN_MONEY: Record<string, { title: string; direction: ActivityDirection; status: string }> = {
  ReserveReceived: { title: 'Received in reserve', direction: 'in', status: 'committed' },
  // This record does not know whose transaction it was, so the title is true of a gift and of an own deposit.
  AccountReceived: { title: 'Added to account', direction: 'in', status: 'committed' },
  CollateralRequested: { title: 'Securing your balance', direction: 'neutral', status: 'requested' },
  CollateralLocked: { title: 'Balance secured', direction: 'neutral', status: 'committed' },
};

const eventFromChainMoney = (
  journal: PersistedActivityJournal,
  index: number,
  rawType: string,
  data: RawRecord,
  entityId: string,
): RuntimeActivityEvent | null => {
  const entry = CHAIN_MONEY[rawType];
  if (!entry) return null;
  const counterpartyId = normalizeId(data['counterpartyId']);
  return makeEvent(journal, index, {
    kind: 'onchain',
    type: 'j_event',
    source: 'runtime_log',
    ...entry,
    subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
    entityId,
    ...(counterpartyId ? { counterpartyId } : {}),
    tokenId: numberValue(data['tokenId']),
    amount: bigintText(data['amount']),
    ...(data['feeAmount'] !== undefined ? { feeTokenId: numberValue(data['tokenId']), feeAmount: bigintText(data['feeAmount']) } : {}),
    ...(typeof data['requestId'] === 'string' ? { orderId: data['requestId'] } : {}),
    txHash: textValue(data['txHash']),
    rawType,
  });
};

const accountCounterparty = (fromEntityId: string, toEntityId: string, viewedEntityId: string): string | undefined => {
  if (viewedEntityId === fromEntityId) return toEntityId || undefined;
  if (viewedEntityId === toEntityId) return fromEntityId || undefined;
  return toEntityId || fromEntityId || undefined;
};

/** A hub that could not lock the money in time gave the prepaid fee back. */
const eventFromFeeRefund = (
  journal: PersistedActivityJournal,
  index: number,
  data: RawRecord,
  direction: ActivityDirection,
  base: Pick<RuntimeActivityEvent, 'entityId' | 'counterpartyId'>,
): RuntimeActivityEvent => makeEvent(journal, index, {
  kind: 'offchain',
  type: 'account',
  source: 'runtime_input',
  direction,
  title: 'Deposit fee returned',
  subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['requestTokenId']) ?? '?'}`,
  status: 'returned',
  ...base,
  tokenId: numberValue(data['requestTokenId']),
  amount: bigintText(data['amount']),
  orderId: String(data['requestId'] ?? ''),
  rawType: 'rebalance_refund',
});

const eventFromAccountFrameTx = (
  journal: PersistedActivityJournal,
  index: number,
  inputEntityId: string,
  accountInput: RawRecord,
  tx: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent => {
  const txType = String(tx['type'] || 'unknown');
  const data = recordValue(tx['data']);
  const fromEntityId = normalizeId(accountInput['fromEntityId']) || inputEntityId;
  const toEntityId = normalizeId(accountInput['toEntityId']);
  const direction = inferDirection(fromEntityId, toEntityId, viewedEntityId);
  const counterpartyId = accountCounterparty(fromEntityId, toEntityId, viewedEntityId);
  const base = {
    entityId: viewedEntityId || inputEntityId,
    ...(counterpartyId ? { counterpartyId } : {}),
  };

  switch (txType) {
    case 'direct_payment': {
      const sourceEntityId = normalizeId(data['fromEntityId']) || fromEntityId;
      const targetEntityId = normalizeId(data['toEntityId']) || normalizeId(data['targetEntityId']) || toEntityId;
      const paymentDirection = inferDirection(sourceEntityId, targetEntityId, viewedEntityId);
      // The route of an arrived payment ends here, so only the Account names the side that the money came from.
      const paymentCounterparty = paymentDirection === 'in'
        ? counterpartyId
        : routeCounterparty(data['route'], viewedEntityId, targetEntityId || counterpartyId);
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'payment',
        source: 'runtime_input',
        direction: paymentDirection,
        title: paymentDirection === 'in' ? 'Payment received' : paymentDirection === 'out' ? 'Payment sent' : 'Payment routed',
        subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'} ${paymentDirection === 'in' ? `from ${shortId(sourceEntityId)}` : `to ${shortId(targetEntityId)}`}`,
        status: 'committed',
        entityId: viewedEntityId || inputEntityId,
        ...(paymentCounterparty ? { counterpartyId: paymentCounterparty } : {}),
        tokenId: numberValue(data['tokenId']),
        amount: bigintText(data['amount']),
        ...(Array.isArray(data['route']) && data['description'] === unwrittenPaymentNote(data['route'].at(-1))
          ? {} : personNote(data['description'])),
        rawType: txType,
      });
    }
    case 'htlc_lock':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'payment',
        source: 'runtime_input',
        direction,
        title: direction === 'in' ? 'Payment received' : direction === 'out' ? 'Payment sent' : 'Payment routed',
        subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'} locked with HTLC`,
        status: 'locked',
        ...base,
        tokenId: numberValue(data['tokenId']),
        amount: bigintText(data['amount']),
        hash: typeof data['hashlock'] === 'string' ? data['hashlock'] : undefined,
        rawType: txType,
      });
    case 'htlc_resolve':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'payment',
        source: 'runtime_input',
        direction,
        title: String(data['outcome'] || '') === 'secret' ? 'Payment finalized' : 'Payment failed',
        subtitle: String(data['reason'] || data['outcome'] || 'HTLC resolved'),
        status: String(data['outcome'] || '') === 'secret' ? 'finalized' : 'failed',
        ...base,
        rawType: txType,
      });
    case 'swap_offer':
      return { ...eventFromSwap(journal, index, inputEntityId, 'placeSwapOffer', data, viewedEntityId), ...base };
    case 'swap_cancel_request':
      return { ...eventFromSwap(journal, index, inputEntityId, 'proposeCancelSwap', data, viewedEntityId), ...base };
    case 'swap_resolve':
      return { ...eventFromSwap(journal, index, inputEntityId, 'swap_resolve', data, viewedEntityId), ...base };
    case 'add_delta':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'account',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'Token lane opened',
        subtitle: `Token ${numberValue(data['tokenId']) ?? '?'}`,
        status: 'created',
        ...base,
        tokenId: numberValue(data['tokenId']),
        rawType: txType,
      });
    case 'set_credit_limit':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'account',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'Credit limit updated',
        subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
        status: 'updated',
        ...base,
        tokenId: numberValue(data['tokenId']),
        amount: bigintText(data['amount']),
        rawType: txType,
      });
    case 'credit_request':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'account',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'Credit requested',
        subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
        status: 'updated',
        ...base,
        tokenId: numberValue(data['tokenId']),
        amount: bigintText(data['amount']),
        rawType: txType,
      });
    case 'request_collateral':
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'account',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'Collateral requested',
        subtitle: `${bigintText(data['amount']) ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
        status: 'updated',
        ...base,
        tokenId: numberValue(data['tokenId']),
        amount: bigintText(data['amount']),
        rawType: txType,
      });
    case 'rebalance_refund':
      return eventFromFeeRefund(journal, index, data, direction, base);
    default:
      return makeEvent(journal, index, {
        kind: normalizeKind(txType),
        type: normalizeType(txType),
        source: 'runtime_input',
        direction: 'neutral',
        title: txType,
        subtitle: `Account frame transaction committed in frame ${journal.height}`,
        status: 'committed',
        ...base,
        rawType: txType,
      });
  }
};

/** The rows of one Account frame that the other side proposed and this Entity committed. */
const eventsFromReceivedFrame = (
  journal: PersistedActivityJournal,
  startIndex: number,
  data: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent[] => {
  const entityId = normalizeId(data['entityId']);
  // Another Entity of this Runtime has its own records of what it did.
  if (viewedEntityId && viewedEntityId !== entityId) return [];
  const parties = { fromEntityId: data['counterpartyId'], toEntityId: entityId };
  const accountTxs = Array.isArray(data['accountTxs']) ? data['accountTxs'] as RawRecord[] : [];
  // Each validator of a company on this device commits the frame, so its rows are named by the frame.
  return accountTxs.map((accountTx, offset) => ({
    ...eventFromAccountFrameTx(journal, startIndex + offset, entityId, parties, accountTx, viewedEntityId),
    id: `${normalizeId(data['accountFrameHash'])}:${offset}`,
  }));
};

const eventFromEntityTx = (
  journal: PersistedActivityJournal,
  index: number,
  inputEntityId: string,
  tx: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent | null => {
  const txType = String(tx['type'] || 'unknown');
  const data = recordValue(tx['data']);
  if (viewedEntityId && normalizeId(inputEntityId) !== viewedEntityId && !payloadMentionsEntity(tx, viewedEntityId)) {
    return null;
  }
  switch (txType) {
    // A received frame is no fact yet: its rows come from the commit.
    case 'accountInput':
      return null;
    case 'directPayment':
      // The payee has its own record, the committed Account frame. This command says only what the payer signed.
      if (viewedEntityId && normalizeId(inputEntityId) !== viewedEntityId) return null;
      return eventFromDirectPayment(journal, index, normalizeId(inputEntityId), data, viewedEntityId);
    case 'htlcPayment':
      return null;
    case 'placeSwapOffer':
    case 'cancelSwap':
    case 'cancelSwapOffer':
    case 'proposeCancelSwap':
      return eventFromSwap(journal, index, normalizeId(inputEntityId), txType, data, viewedEntityId);
    case 'prepareCrossJurisdictionSwap':
    case 'registerCrossJurisdictionSwap':
    case 'crossJurisdictionFillNotice':
      return eventFromCrossJurisdiction(journal, index, normalizeId(inputEntityId), txType, data, viewedEntityId);
    case 'openAccount': {
      const counterpartyId = normalizeId(data['targetEntityId']);
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'account',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'Account opened',
        subtitle: `Bilateral account with ${shortId(counterpartyId)}`,
        status: 'created',
        entityId: viewedEntityId || normalizeId(inputEntityId),
        counterpartyId,
        rawType: txType,
      });
    }
    case 'j_event':
      return makeEvent(journal, index, {
        kind: 'onchain',
        type: 'j_event',
        source: 'runtime_input',
        direction: 'neutral',
        title: 'On-chain event observed',
        subtitle: String(data['type'] || data['eventName'] || txType),
        status: 'observed',
        entityId: viewedEntityId || normalizeId(inputEntityId),
        rawType: txType,
      });
    case 'settle_propose':
    case 'settle_update':
    case 'settle_approve':
    case 'settle_execute':
    case 'settle_reject': {
      const counterpartyId = normalizeId(data['counterpartyEntityId']);
      const ops = Array.isArray(data['ops']) ? data['ops'].map(recordValue) : [];
      // Only the proposer's lone collateral withdrawal is one amount of one token.
      const own = !viewedEntityId || normalizeId(inputEntityId) === viewedEntityId;
      const withdrawal = own && ops.length === 1 && ops[0]?.['type'] === 'c2r' ? ops[0] : null;
      const next = recordValue(Array.isArray(recordValue(data['continuation'])['actions']) ? (recordValue(data['continuation'])['actions'] as unknown[])[0] : null);
      // The next step says who gets the money: an address outside xln, or the reserve or the account of another person.
      const recipient = withdrawal ? normalizeId(next['receivingEntity'] ?? next['toEntityId'] ?? next['receivingEntityId']) : '';
      return makeEvent(journal, index, {
        kind: 'offchain',
        type: 'settlement',
        source: 'runtime_input',
        direction: recipient && recipient !== normalizeId(inputEntityId) ? 'out' : 'neutral',
        title: `Settlement ${txType.replace(/^settle_/, '')}`,
        subtitle: `Account ${shortId(counterpartyId)}`,
        status: txType,
        entityId: viewedEntityId || normalizeId(inputEntityId),
        counterpartyId: recipient || counterpartyId,
        ...(withdrawal ? { tokenId: numberValue(withdrawal['tokenId']), amount: bigintText(withdrawal['amount']) } : {}),
        rawType: txType,
      });
    }
    default:
      return eventFromBatchTx(journal, index, txType, data, normalizeId(inputEntityId), viewedEntityId)
        ?? makeEvent(journal, index, {
        kind: normalizeKind(txType),
        type: normalizeType(txType),
        source: 'runtime_input',
        direction: 'neutral',
        title: txType,
        subtitle: `Runtime transaction committed in frame ${journal.height}`,
        status: 'committed',
        entityId: viewedEntityId || normalizeId(inputEntityId),
        rawType: txType,
      });
  }
};

/** A swap between networks moved the amounts of its close, not those of the signed order. */
const eventFromCrossSwapClose = (
  journal: PersistedActivityJournal,
  index: number,
  data: RawRecord,
  entityId: string,
): RuntimeActivityEvent => {
  const paid = data['leg'] === 'source';
  const received = {
    tokenId: numberValue(data['targetTokenId']),
    amount: bigintText(data['targetAmount']),
    network: textValue(data['targetJurisdiction']),
  };
  const traded = received.amount !== undefined && received.amount !== '0';
  // When nothing moved, the row keeps the amounts of the signed order, because two zeros name no order.
  const untouched = !traded && (!paid || bigintText(data['sourceAmount']) === '0');
  const orderId = String(data['orderId'] ?? '');
  return makeEvent(journal, index, {
    kind: 'offchain',
    type: 'cross_swap',
    source: 'runtime_log',
    direction: paid ? 'out' : 'in',
    title: traded ? 'Swapped across networks' : 'Swap across networks closed',
    subtitle: `Order ${orderId.slice(0, 10)} ${traded ? 'settled' : 'closed without a trade'}`,
    status: traded ? 'settled' : 'cancelled',
    entityId,
    counterpartyId: normalizeId(data[paid ? 'targetEntityId' : 'sourceEntityId']),
    // The receiving side knows only the most that the other side may have paid, so it names what it received.
    ...(untouched ? {} : paid
      ? {
          tokenId: numberValue(data['sourceTokenId']),
          amount: bigintText(data['sourceAmount']),
          network: textValue(data['sourceJurisdiction']),
          quoteTokenId: received.tokenId,
          quoteAmount: received.amount,
          quoteNetwork: received.network,
        }
      : received),
    orderId,
    rawType: 'CrossSwapClosed',
  });
};

/** A wallet asks for its rows by type and never for the type "system", so a command without a type is of its Account. */
const commandType = (txType: string): ActivityType => {
  const name = txType.toLowerCase();
  if (name.includes('cross')) return 'cross_swap';
  if (name.startsWith('lending')) return 'lending';
  const type = normalizeType(txType);
  return type === 'system' ? 'account' : type;
};

/** A payment that this hub held for the payee when their dispute began; the final proof of the dispute decides it. */
const eventFromPaymentInDoubt = (
  journal: PersistedActivityJournal,
  index: number,
  data: RawRecord,
  entityId: string,
): RuntimeActivityEvent => makeEvent(journal, index, {
  kind: 'offchain',
  type: 'account',
  source: 'runtime_log',
  direction: 'out',
  title: 'Payment in doubt',
  subtitle: 'May be paid by the dispute, check the final proof',
  status: 'in doubt',
  entityId,
  counterpartyId: normalizeId(data['counterpartyId']),
  tokenId: numberValue(data['tokenId']),
  amount: bigintText(data['amount']),
  hash: textValue(data['accountFrameHash']),
  rawType: 'PaymentInDoubt',
});

const DISPUTE_TITLES: Record<string, readonly [byUs: string, byThem: string]> = {
  started: ['Dispute started', 'The other side started a dispute'],
  answered: ['Dispute answered', 'The other side answered the dispute'],
};

/** A sum below zero is one that this side owes at the start, or that its reserve paid at the end. */
const eventFromDispute = (
  journal: PersistedActivityJournal,
  index: number,
  data: RawRecord,
  entityId: string,
): RuntimeActivityEvent => {
  const recorded = bigintText(data['amount']);
  const owed = recorded?.startsWith('-') ?? false;
  const titles = DISPUTE_TITLES[String(data['stage'])];
  return makeEvent(journal, index, {
    kind: 'onchain',
    type: 'j_event',
    source: 'runtime_log',
    direction: titles || !recorded ? 'neutral' : owed ? 'out' : 'in',
    title: titles?.[data['byUs'] === true ? 0 : 1] ?? (!recorded ? 'Dispute finished' : owed ? 'Paid in a dispute' : 'Paid out by a dispute'),
    subtitle: `${recorded ?? '0'} token ${numberValue(data['tokenId']) ?? '?'}`,
    status: !titles ? 'done' : !recorded ? 'recorded' : owed ? 'you owe' : 'your claim',
    entityId,
    counterpartyId: normalizeId(data['counterpartyId']),
    tokenId: numberValue(data['tokenId']),
    amount: recorded?.replace('-', ''),
    txHash: textValue(data['txHash']),
    rawType: 'DisputeRecord',
  });
};

/** How a command of this Entity ended. Null when the record belongs to another Entity of the same Runtime. */
const eventFromOutcome = (
  journal: PersistedActivityJournal,
  index: number,
  message: string,
  data: RawRecord,
  viewedEntityId: string,
): RuntimeActivityEvent | null => {
  const entityId = normalizeId(data['entityId']);
  if (viewedEntityId && viewedEntityId !== entityId) return null;
  if (message === 'CrossSwapClosed') return eventFromCrossSwapClose(journal, index, data, entityId);
  if (message === 'PaymentInDoubt') return eventFromPaymentInDoubt(journal, index, data, entityId);
  if (message === 'DisputeRecord') return eventFromDispute(journal, index, data, entityId);
  if (message === 'LendingSettled') return eventFromLending(journal, index, data, entityId);
  const chainMoney = eventFromChainMoney(journal, index, message, data, entityId);
  if (chainMoney) return chainMoney;
  const refused = message === 'CommandRefused';
  const rawType = refused ? String(data['txType'] ?? message) : message;
  const type = commandType(rawType);
  const orderId = data['offerId'] ?? data['orderId'];
  const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
  const targetEntityId = normalizeId(data['targetEntityId']);
  const counterpartyId = normalizeId(data['counterpartyId'] ?? data['counterpartyEntityId'])
    || (type === 'payment' ? '' : targetEntityId);
  return makeEvent(journal, index, {
    kind: 'offchain',
    type,
    source: 'runtime_log',
    direction: 'out',
    title: message === 'PaymentSent' ? 'Payment sent' : refused ? `Refused: ${rawType}` : 'Payment failed',
    subtitle: reason,
    status: message === 'PaymentSent' ? 'committed' : refused ? 'refused' : 'failed',
    entityId,
    ...(counterpartyId ? { counterpartyId } : {}),
    ...(type === 'payment' ? { recipientId: targetEntityId } : {}),
    tokenId: numberValue(data['giveTokenId'] ?? data['tokenId']),
    amount: bigintText(data['giveAmount'] ?? data['amount']),
    quoteTokenId: numberValue(data['wantTokenId']),
    quoteAmount: bigintText(data['wantAmount']),
    ...(message === 'PaymentSent' && data['feeAmount'] !== undefined
      ? { feeTokenId: numberValue(data['tokenId']), feeAmount: bigintText(data['feeAmount']) }
      : {}),
    ...(typeof orderId === 'string' ? { orderId } : {}),
    ...(reason ? { reason } : {}),
    rawType,
  });
};

const OUTCOME_EVENTS = new Set(['PaymentSent', 'PaymentFailed', 'CommandRefused', 'CrossSwapClosed', 'LendingSettled', 'PaymentInDoubt', 'DisputeRecord', ...Object.keys(CHAIN_MONEY)]);

const eventFromLog = (
  journal: PersistedActivityJournal,
  index: number,
  log: FrameLogEntry,
  viewedEntityId: string,
): RuntimeActivityEvent | null => {
  if (viewedEntityId && normalizeId(log.entityId) !== viewedEntityId && !payloadMentionsEntity(log.data, viewedEntityId)) {
    return null;
  }
  const message = String(log.message || 'Runtime event');
  const data = recordValue(log.data);
  if (OUTCOME_EVENTS.has(message)) return eventFromOutcome(journal, index, message, data, viewedEntityId);
  const sourceEntityId = normalizeId(data['fromEntity'] ?? data['debtor'] ?? data['entityId'] ?? log.entityId);
  const targetEntityId = normalizeId(data['toEntity'] ?? data['creditor'] ?? data['targetEntityId']);
  const direction = inferDirection(sourceEntityId, targetEntityId, viewedEntityId);
  const observedJEvent = message === 'JEventReceived'
    ? String(data['eventType'] ?? '').trim()
    : '';
  const type: ActivityType = message === 'HtlcInitiated' || message === 'HtlcReceived' || message === 'HtlcFinalized' || message === 'HtlcFailed'
    ? 'payment'
    : normalizeType(message);
  const kind = normalizeKind(message, log.category);
  const title =
    message === 'HtlcInitiated'
      ? 'Payment started'
      : message === 'HtlcReceived'
      ? 'Payment received'
      : message === 'HtlcFinalized'
        ? 'Payment finalized'
        : message === 'HtlcFailed'
          ? 'Payment failed'
          : message === 'JBatchQueued'
            ? 'J-batch queued'
            : message === 'JEventReceived'
              ? observedJEvent || 'On-chain event received'
              : message;
  const status =
    message === 'HtlcInitiated'
      ? 'started'
      : message === 'HtlcReceived'
      ? 'received'
      : message === 'HtlcFinalized'
        ? 'finalized'
        : message === 'HtlcFailed'
          ? 'failed'
          : message === 'SettlementRefused'
          ? String(data['reason'] ?? '')
          : log.level === 'error'
            ? 'error'
            : log.level === 'warn'
              ? 'warning'
              : 'recorded';
  return makeEvent(journal, index, {
    kind,
    type,
    source: 'runtime_log',
    direction,
    title,
    // The wallet finds the ended move by this line: the settlement records name their Account in the same words.
    subtitle: message === 'SettlementRefused' ? `Account ${shortId(data['counterpartyId'])}` : `${log.category}/${log.level}${data['blockNumber'] !== undefined ? `, J#${numberValue(data['blockNumber'])}` : ''}${data['amount'] !== undefined || data['amountPaid'] !== undefined || data['amountForgiven'] !== undefined ? `, ${bigintText(data['amount'] ?? data['amountPaid'] ?? data['amountForgiven'])} token ${numberValue(data['tokenId']) ?? '?'}` : ''}`,
    status,
    entityId: viewedEntityId || sourceEntityId || normalizeId(log.entityId),
    counterpartyId: direction === 'in' ? sourceEntityId : targetEntityId || undefined,
    tokenId: numberValue(data['tokenId']),
    amount: bigintText(data['amount'] ?? data['amountPaid'] ?? data['amountForgiven']),
    orderId: typeof data['orderId'] === 'string' ? data['orderId'] : undefined,
    hash: typeof data['hashlock'] === 'string' ? data['hashlock'] : undefined,
    ...personNote(data['description']),
    ...(message === 'HtlcInitiated' ? { feeTokenId: numberValue(data['tokenId']), feeAmount: bigintText(data['fee']) } : {}),
    ...(message === 'HtlcFailed' && typeof data['reason'] === 'string' ? { reason: data['reason'] } : {}),
    ...(typeof data['txHash'] === 'string' ? { txHash: data['txHash'] } : {}),
    rawType: observedJEvent || message,
  });
};

export const buildRuntimeActivityEvents = (
  journal: PersistedActivityJournal,
  filters: RuntimeActivityFilters = {},
): RuntimeActivityEvent[] => {
  const viewedEntityId = normalizeId(filters.entityId);
  const events: RuntimeActivityEvent[] = [];
  let index = 0;
  const input = journal.runtimeInput;
  for (const entityInput of input?.entityInputs ?? []) {
    const inputEntityId = normalizeId(entityInput?.entityId);
    for (const tx of entityInput?.entityTxs ?? []) {
      const event = eventFromEntityTx(journal, index++, inputEntityId, tx as RawRecord, viewedEntityId);
      if (event && eventMatchesFilters(event, filters)) events.push(event);
    }
  }
  for (const jInput of input?.jInputs ?? []) {
    if (viewedEntityId && !payloadMentionsEntity(jInput, viewedEntityId)) continue;
    const event = makeEvent(journal, index++, {
      kind: 'onchain',
      type: 'j_batch',
      source: 'j_input',
      direction: 'neutral',
      title: 'J transaction batch queued',
      subtitle: `${jInput.jurisdictionName}: ${jInput.jTxs.length} txs`,
      status: 'queued',
      entityId: viewedEntityId || undefined,
      rawType: 'jInput',
    });
    if (eventMatchesFilters(event, filters)) events.push(event);
  }
  for (const log of journal.logs ?? []) {
    if (log.message === 'AccountFrameReceived') {
      const rows = eventsFromReceivedFrame(journal, index, recordValue(log.data), viewedEntityId);
      index += rows.length;
      events.push(...rows.filter(event => eventMatchesFilters(event, filters)));
      continue;
    }
    const event = eventFromLog(journal, index++, log, viewedEntityId);
    if (event && eventMatchesFilters(event, filters)) events.push(event);
  }
  return events.sort((left, right) => right.timestamp - left.timestamp || right.height - left.height || compareStableText(right.id, left.id));
};
