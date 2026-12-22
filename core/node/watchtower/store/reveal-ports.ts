import { revealPortDeadline, revealPortOrderKey, type RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../protocol/serialization';
import { bytes32, chainIdOf, decodeRevealPortOrder, MAX_REVEAL_PORT_SECONDS } from '../reveal-port';
import {
  ensureWatchtowerStoreOpen, putWithinWatchtowerQuota, REVEAL_PORT_PREFIX, runSerializedAppointmentWrite, SENT_REVEALS_PREFIX,
} from './db';
import { decodeWatchtowerStoredValue } from './decode';
import type { RevealPort, SentReveal, StoredRevealPort, WatchtowerStoreContext } from './types';

const storageKey = (order: RevealPortOrder): string => `${REVEAL_PORT_PREFIX}${revealPortOrderKey(order)}`;

const decodeStoredRevealPort = (raw: string): StoredRevealPort => {
  const record = requireBoundaryRecord(deserializeTaggedJson(raw), 'TOWER_STORED_REVEAL_PORT_INVALID');
  requireExactBoundaryKeys(record, ['order', 'place'], [], 'TOWER_STORED_REVEAL_PORT_FIELDS_INVALID');
  return {
    order: decodeRevealPortOrder(record['order']),
    place: requireBoundaryInteger(record['place'], 'TOWER_STORED_REVEAL_PORT_PLACE_INVALID', 1),
  };
};

/** Every order this tower holds, in the order of acceptance. Read from disk once: each new order is counted against the others. */
const readRevealPorts = async (context: WatchtowerStoreContext): Promise<Map<string, RevealPort>> => {
  await ensureWatchtowerStoreOpen(context);
  const ports: [string, RevealPort][] = [];
  for await (const [key, raw] of context.db.iterator({ gte: REVEAL_PORT_PREFIX, lte: `${REVEAL_PORT_PREFIX}\xff` })) {
    ports.push([key, { ...decodeWatchtowerStoredValue('reveal-port', key, raw, decodeStoredRevealPort), isSettled: false }]);
  }
  return new Map(ports.sort(([, left], [, right]) => left.place - right.place));
};

const keptRevealPorts = (context: WatchtowerStoreContext): Promise<Map<string, RevealPort>> =>
  context.revealPorts ??= readRevealPorts(context);

const isOpenAt = ({ order }: RevealPort, now: number): boolean => now <= revealPortDeadline(order);

/**
 * Accept an order and return its key, if the wallet can pay for it and for every order before it that still holds money
 * on the same chain. `payable` is how many it can pay for now. A user's wallet asks for its open orders again and
 * again, and hears what is true today.
 */
export const putRevealPort = (context: WatchtowerStoreContext, order: RevealPortOrder, payable: number): Promise<string> =>
  runSerializedAppointmentWrite(context, async () => {
    const now = Math.floor(context.now() / 1_000);
    if (revealPortDeadline(order) < now) throw new Error('TOWER_REVEAL_PORT_EXPIRED');
    if (order.sourceDeadline > now + MAX_REVEAL_PORT_SECONDS) throw new Error('TOWER_REVEAL_PORT_TOO_LONG');
    const key = storageKey(order);
    const ports = await keptRevealPorts(context);
    const kept = ports.get(key);
    const place = kept?.place ?? 1 + ([...ports.values()].at(-1)?.place ?? 0);
    const isAhead = (port: RevealPort): boolean => !port.isSettled && port.place < place && isOpenAt(port, now)
      && chainIdOf(port.order.target) === chainIdOf(order.target);
    if (!kept?.isSettled && [...ports.values()].filter(isAhead).length >= payable) {
      throw new Error(`TOWER_REVEAL_PORT_FULL:${order.target}`);
    }
    if (!kept) {
      const port: StoredRevealPort = { order, place };
      await putWithinWatchtowerQuota(context, key, serializeTaggedJson(port));
      ports.set(key, { ...port, isSettled: false });
    }
    return revealPortOrderKey(order);
  });

/** What a sweep has just seen: whether anything is left to carry for this order. */
export const settleRevealPort = async (
  context: WatchtowerStoreContext, order: RevealPortOrder, isSettled: boolean,
): Promise<void> => {
  const ports = await keptRevealPorts(context);
  const port = ports.get(storageKey(order));
  if (port) ports.set(storageKey(order), { ...port, isSettled });
};

/** All orders that some registry still takes a reveal for, in the order of acceptance. */
export const listRevealPorts = async (context: WatchtowerStoreContext, now: number): Promise<RevealPort[]> =>
  [...(await keptRevealPorts(context)).values()].filter(port => isOpenAt(port, now));

/** Orders that no registry would take anything for. */
export const expiredRevealPortKeys = async (context: WatchtowerStoreContext, now: number): Promise<string[]> =>
  [...await keptRevealPorts(context)].flatMap(([key, port]) => isOpenAt(port, now) ? [] : [key]);

const decodeSentReveals = (raw: string): SentReveal[] => {
  const sent: unknown = deserializeTaggedJson(raw);
  if (!Array.isArray(sent)) throw new Error('TOWER_STORED_SENT_REVEALS_INVALID');
  return sent.map(value => {
    const record = requireBoundaryRecord(value, 'TOWER_STORED_SENT_REVEAL_INVALID');
    requireExactBoundaryKeys(record, ['nonce', 'txHash', 'orderKey'], [], 'TOWER_STORED_SENT_REVEAL_FIELDS_INVALID');
    return {
      nonce: requireBoundaryInteger(record['nonce'], 'TOWER_STORED_SENT_REVEAL_NONCE_INVALID'),
      txHash: bytes32(record['txHash'], 'TOWER_STORED_SENT_REVEAL_HASH_INVALID'),
      orderKey: bytes32(record['orderKey'], 'TOWER_STORED_SENT_REVEAL_ORDER_INVALID'),
    };
  });
};

export const listSentReveals = async (context: WatchtowerStoreContext, chainId: number): Promise<SentReveal[]> => {
  await ensureWatchtowerStoreOpen(context);
  const key = `${SENT_REVEALS_PREFIX}${chainId}`;
  const raw = await context.db.get(key);
  return raw === undefined ? [] : decodeWatchtowerStoredValue('sent-reveals', key, raw, decodeSentReveals);
};

export const keepSentReveals = (
  context: WatchtowerStoreContext, chainId: number, sent: readonly SentReveal[],
): Promise<void> => context.db.put(`${SENT_REVEALS_PREFIX}${chainId}`, serializeTaggedJson(sent), { sync: true });
