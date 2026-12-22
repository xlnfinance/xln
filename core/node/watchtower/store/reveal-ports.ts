import { CROSS_J_LEG_MARGIN } from '../../../extensions/cross-j/deadlines';
import { revealPortDeadline, revealPortOrderKey, type RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../protocol/serialization';
import { decodeRevealPortOrder, MAX_REVEAL_PORT_SECONDS } from '../reveal-port';
import { ensureWatchtowerStoreOpen, putWithinWatchtowerQuota, REVEAL_PORT_PREFIX, runSerializedAppointmentWrite } from './db';
import { decodeWatchtowerStoredValue } from './decode';
import type { WatchtowerStoreContext } from './types';

/** `txHash` is the last broadcast for this order, so a restarted tower waits for it instead of paying again. */
export type StoredRevealPort = { order: RevealPortOrder; txHash?: string };

/** Keys sort by the Source deadline, so a sweep reads the orders whose hour has come and no others. */
const deadlineKey = (sourceDeadline: number): string =>
  `${REVEAL_PORT_PREFIX}${String(Math.max(0, sourceDeadline)).padStart(16, '0')}`;

const storageKey = (order: RevealPortOrder): string =>
  `${deadlineKey(order.sourceDeadline)}:${revealPortOrderKey(order)}`;

const decodeStoredRevealPort = (raw: string): StoredRevealPort => {
  const record = requireBoundaryRecord(deserializeTaggedJson(raw), 'TOWER_STORED_REVEAL_PORT_INVALID');
  requireExactBoundaryKeys(record, ['order'], ['txHash'], 'TOWER_STORED_REVEAL_PORT_FIELDS_INVALID');
  const { txHash } = record;
  if (txHash !== undefined && (typeof txHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(txHash))) {
    throw new Error('TOWER_STORED_REVEAL_PORT_TX_INVALID');
  }
  return { order: decodeRevealPortOrder(record['order']), ...(txHash === undefined ? {} : { txHash }) };
};

/**
 * Accept an order and return its key. A wallet sends its open orders again after every restart, and that must not
 * erase the broadcast already made for one of them.
 */
export const putRevealPort = (context: WatchtowerStoreContext, order: RevealPortOrder): Promise<string> =>
  runSerializedAppointmentWrite(context, async () => {
    const now = Math.floor(context.now() / 1_000);
    if (revealPortDeadline(order) < now) throw new Error('TOWER_REVEAL_PORT_EXPIRED');
    if (order.sourceDeadline > now + MAX_REVEAL_PORT_SECONDS) throw new Error('TOWER_REVEAL_PORT_TOO_LONG');
    await ensureWatchtowerStoreOpen(context);
    const key = storageKey(order);
    if (await context.db.get(key) === undefined) {
      await putWithinWatchtowerQuota(context, key, serializeTaggedJson({ order } satisfies StoredRevealPort));
    }
    return revealPortOrderKey(order);
  });

export const recordRevealPortTx = (context: WatchtowerStoreContext, order: RevealPortOrder, txHash: string): Promise<void> =>
  runSerializedAppointmentWrite(context, () => putWithinWatchtowerQuota(
    context, storageKey(order), serializeTaggedJson({ order, txHash: txHash.toLowerCase() } satisfies StoredRevealPort),
  ));

/** Orders whose Source registry takes no more writes while the Target registry still does. */
export const listDueRevealPorts = async (context: WatchtowerStoreContext, now: number): Promise<StoredRevealPort[]> => {
  await ensureWatchtowerStoreOpen(context);
  const due: StoredRevealPort[] = [];
  for await (const [key, raw] of context.db.iterator({ gte: deadlineKey(now - CROSS_J_LEG_MARGIN), lt: deadlineKey(now) })) {
    due.push(decodeWatchtowerStoredValue('reveal-port', key, raw, decodeStoredRevealPort));
  }
  return due;
};

/** Orders that no registry would take anything for. */
export const expiredRevealPortKeys = (context: WatchtowerStoreContext, now: number): Promise<string[]> =>
  context.db.keys({ gte: REVEAL_PORT_PREFIX, lt: deadlineKey(now - CROSS_J_LEG_MARGIN) }).all();
