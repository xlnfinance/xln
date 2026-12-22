import { revealPortDeadline, revealPortOrderKey, type RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../protocol/serialization';
import { decodeRevealPortOrder, MAX_REVEAL_PORT_SECONDS } from '../reveal-port';
import { ensureWatchtowerStoreOpen, putWithinWatchtowerQuota, REVEAL_PORT_PREFIX, runSerializedAppointmentWrite } from './db';
import { decodeWatchtowerStoredValue } from './decode';
import type { StoredRevealPort, WatchtowerStoreContext } from './types';

const storageKey = (order: RevealPortOrder): string => `${REVEAL_PORT_PREFIX}${revealPortOrderKey(order)}`;

const decodeStoredRevealPort = (raw: string): StoredRevealPort => {
  const record = requireBoundaryRecord(deserializeTaggedJson(raw), 'TOWER_STORED_REVEAL_PORT_INVALID');
  requireExactBoundaryKeys(record, ['order'], ['txHash'], 'TOWER_STORED_REVEAL_PORT_FIELDS_INVALID');
  const { txHash } = record;
  if (txHash !== undefined && (typeof txHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(txHash))) {
    throw new Error('TOWER_STORED_REVEAL_PORT_TX_INVALID');
  }
  return { order: decodeRevealPortOrder(record['order']), ...(txHash === undefined ? {} : { txHash }) };
};

/** Every order this tower holds. It is read from disk once, because each new order is counted against all the others. */
const readRevealPorts = async (context: WatchtowerStoreContext): Promise<Map<string, StoredRevealPort>> => {
  await ensureWatchtowerStoreOpen(context);
  const ports = new Map<string, StoredRevealPort>();
  for await (const [key, raw] of context.db.iterator({ gte: REVEAL_PORT_PREFIX, lte: `${REVEAL_PORT_PREFIX}\xff` })) {
    ports.set(key, decodeWatchtowerStoredValue('reveal-port', key, raw, decodeStoredRevealPort));
  }
  return ports;
};

const keptRevealPorts = (context: WatchtowerStoreContext): Promise<Map<string, StoredRevealPort>> =>
  context.revealPorts ??= readRevealPorts(context);

const writeRevealPort = async (context: WatchtowerStoreContext, port: StoredRevealPort): Promise<void> => {
  const key = storageKey(port.order);
  const ports = await keptRevealPorts(context);
  await putWithinWatchtowerQuota(context, key, serializeTaggedJson(port));
  ports.set(key, port);
};

/**
 * Accept an order and return its key, if the wallet can pay for it and for every other order that waits on the same
 * Target network. `payable` is how many it can pay for now. A wallet sends its open orders again and again: that must
 * not erase the broadcast already made for one of them, and the answer is the one that is true today.
 */
export const putRevealPort = (context: WatchtowerStoreContext, order: RevealPortOrder, payable: number): Promise<string> =>
  runSerializedAppointmentWrite(context, async () => {
    const now = Math.floor(context.now() / 1_000);
    if (revealPortDeadline(order) < now) throw new Error('TOWER_REVEAL_PORT_EXPIRED');
    if (order.sourceDeadline > now + MAX_REVEAL_PORT_SECONDS) throw new Error('TOWER_REVEAL_PORT_TOO_LONG');
    const ports = await keptRevealPorts(context);
    const kept = ports.get(storageKey(order));
    const isWaiting = (port: StoredRevealPort): boolean => !port.txHash && port !== kept && port.order.target === order.target;
    if (!kept?.txHash && [...ports.values()].filter(isWaiting).length >= payable) {
      throw new Error(`TOWER_REVEAL_PORT_UNFUNDED:${order.target}`);
    }
    if (!kept) await writeRevealPort(context, { order });
    return revealPortOrderKey(order);
  });

export const recordRevealPortTx = (context: WatchtowerStoreContext, order: RevealPortOrder, txHash: string): Promise<void> =>
  runSerializedAppointmentWrite(context, () => writeRevealPort(context, { order, txHash: txHash.toLowerCase() }));

/** Orders whose Source registry takes no more writes while the Target registry still does. */
export const listDueRevealPorts = async (context: WatchtowerStoreContext, now: number): Promise<StoredRevealPort[]> =>
  [...(await keptRevealPorts(context)).values()]
    .filter(({ order }) => order.sourceDeadline < now && now <= revealPortDeadline(order));

/** Orders that no registry would take anything for. */
export const expiredRevealPortKeys = async (context: WatchtowerStoreContext, now: number): Promise<string[]> =>
  [...await keptRevealPorts(context)].flatMap(([key, { order }]) => revealPortDeadline(order) < now ? [key] : []);
