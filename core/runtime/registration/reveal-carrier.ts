import { getLocalSignerPrivateKey, getSignerPrivateKey } from '../../account/crypto';
import {
  isRevealBeneficiary,
  isRevealWorthCarrying,
  planRevealPort,
  revealPortDeadline,
  revealPortOrderKey,
  revealPortOrderOf,
  revealRegistryOf,
  type RevealPortOrder,
} from '../../extensions/cross-j/reveal-port';
import type { JAdapter } from '../../jurisdiction/adapter/types';
import { getJurisdictionStackId } from '../../jurisdiction/machine/jurisdiction-stack';
import { toUnixMs, unixMsToUnixSFloor } from '../../protocol/units';
import { createStructuredLogger } from '../../support/logger';
import { getWallClockMs } from '../../support/time';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import type { RuntimeReplica } from '../types';
import { getLiveJAdapterEntries } from '../j-submit/live-jadapters';

/**
 * Carries disclosed reveals to the Target registry for the Entities this Runtime holds the keys of: a watchtower for
 * its own user, on the same plan as the real one.
 *
 * It is no part of any transition. The committed routes say what is open and the two registry slots say what is left to
 * do, so nothing goes through a frame or the WAL and a restart loses nothing. A failure belongs to one order and only
 * delays it.
 */
export type RevealCarrier = {
  timer?: ReturnType<typeof setInterval> | undefined;
  /** When an order may be tried again, by its key. */
  pauses: Map<string, number>;
  /** The pairs of chains it works on now. */
  busy: Set<string>;
};

const SCAN_MS = 5_000;
const RETRY_MS = 30_000;

const carrierLog = createStructuredLogger('runtime.reveal-carrier');

const carrierOf = (env: RuntimeReplica): RevealCarrier =>
  (ensureRuntimeInfrastructure(env).revealCarrier ??= { pauses: new Map(), busy: new Set() });

type DueOrder = { order: RevealPortOrder; signerId: string };

/**
 * Every order that may have something to carry now, once per slot. Until the Source slot closes, that is an order whose
 * reveal this Runtime saw on the Source chain. Afterwards it is every open one: a reveal can be older than the route it
 * pays, and then no event announces it.
 */
const listDueOrders = (env: RuntimeReplica, nowSeconds: number): ReadonlyMap<string, DueOrder> => {
  const replicas = [...env.state.eReplicas.values()];
  const disclosed = new Map<string, number>();
  for (const { entityId, state } of replicas) {
    for (const route of state.crossJurisdictionSwaps?.values() ?? []) {
      if (!route.sourceRegistryFillRatio || route.source.entityId.toLowerCase() !== entityId.toLowerCase()) continue;
      const order = revealPortOrderOf(route);
      if (!order) continue;
      const key = revealPortOrderKey(order);
      disclosed.set(key, Math.max(route.sourceRegistryFillRatio, disclosed.get(key) ?? 0));
    }
  }
  const due = new Map<string, DueOrder>();
  for (const { entityId, signerId, state } of replicas) {
    if (!state.crossJurisdictionSwaps || getLocalSignerPrivateKey(env, signerId) === null) continue;
    for (const route of state.crossJurisdictionSwaps.values()) {
      const order = isRevealBeneficiary(route, entityId) ? revealPortOrderOf(route) : null;
      if (!order || nowSeconds > revealPortDeadline(order)) continue;
      const isSourceClosed = nowSeconds > order.sourceDeadline;
      if (!isSourceClosed && disclosed.size === 0) continue;
      const key = revealPortOrderKey(order);
      if (isSourceClosed || isRevealWorthCarrying(disclosed.get(key) ?? 0, route.targetRegistryFillRatio ?? 0, false)) {
        due.set(key, { order, signerId });
      }
    }
  }
  return due;
};

const requireLiveStack = (env: RuntimeReplica, stackId: string): JAdapter => {
  const live = getLiveJAdapterEntries(env).find(({ adapter: { chainId, addresses } }) =>
    getJurisdictionStackId({ chainId, depositoryAddress: addresses.depository }) === stackId);
  if (!live) throw new Error(`REVEAL_CARRIER_CHAIN_NOT_CONNECTED:${stackId}`);
  return live.adapter;
};

const carry = async (env: RuntimeReplica, key: string, { order, signerId }: DueOrder, nowSeconds: number): Promise<void> => {
  const open = async (stackId: string) => revealRegistryOf(requireLiveStack(env, stackId));
  const registration = await planRevealPort(order, open, nowSeconds);
  if (!registration) return;
  const txHash = await requireLiveStack(env, order.target)
    .registerHashLadderReveal(getSignerPrivateKey(env, signerId), registration);
  carrierLog.info('sent', { order: key, target: order.target, fillRatio: registration.witness.fillRatio, txHash });
};

/**
 * One pass. Orders between the same two chains go one after another, and other pairs go side by side: a chain that does
 * not answer holds up only its own orders, and a batch that the same signer has to send waits for one reveal, not for a
 * whole row of them.
 */
export const carryDueReveals = async (env: RuntimeReplica, now = getWallClockMs()): Promise<void> => {
  const { pauses, busy } = carrierOf(env);
  for (const [key, until] of pauses) if (until <= now) pauses.delete(key);
  const nowSeconds = unixMsToUnixSFloor(toUnixMs(now));
  const rows = new Map<string, [string, DueOrder][]>();
  for (const [key, due] of listDueOrders(env, nowSeconds)) {
    const pair = `${due.order.source}|${due.order.target}`;
    if (pauses.has(key) || busy.has(pair)) continue;
    const row = rows.get(pair) ?? [];
    row.push([key, due]);
    rows.set(pair, row);
  }
  await Promise.all([...rows].map(async ([pair, row]) => {
    busy.add(pair);
    for (const [key, due] of row) {
      pauses.set(key, now + RETRY_MS);
      try {
        await carry(env, key, due, nowSeconds);
      } catch (error) {
        carrierLog.warn('retry_later', { order: key, error: error instanceof Error ? error.message : String(error) });
      }
    }
    busy.delete(pair);
  }));
};

export const startRevealCarrier = (env: RuntimeReplica): void => {
  const carrier = carrierOf(env);
  if (carrier.timer !== undefined) return;
  const pass = (): void => void carryDueReveals(env).catch(error => {
    carrierLog.error('pass_failed', { error: error instanceof Error ? error.message : String(error) });
  });
  carrier.timer = setInterval(pass, SCAN_MS);
  pass();
};

/** An attempt that already left is not waited for: its transaction needs no Runtime, and the next one reads the slot. */
export const stopRevealCarrier = (env: RuntimeReplica): void => {
  const carrier = env.infrastructure?.revealCarrier;
  clearInterval(carrier?.timer);
  if (carrier) carrier.timer = undefined;
};
