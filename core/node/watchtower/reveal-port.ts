import { ethers } from 'ethers';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { CROSS_J_LEG_MARGIN } from '../../extensions/cross-j/deadlines';
import { parseJurisdictionStackIdentity } from '../../jurisdiction/machine/jurisdiction-stack';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../protocol/boundary-validation';
import type { EntityReplica } from '../../entity/types';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

/**
 * An order to carry one hash-ladder reveal from the Source registry to the Target registry while its user is away.
 *
 * A registry takes a reveal from anyone and keeps the highest one, so the tower needs no authority and gets none. The
 * order names a ladder, two stacks and one deadline. It does not say whose swap this is or what it is worth.
 */
export type RevealPortOrder = Readonly<{
  fullHash: string;
  partialRoot: string;
  sourceDeadline: number;
  source: string;
  target: string;
}>;

/** No swap that a tower covers is open for longer, so this is also how far back it looks for a reveal. */
export const MAX_REVEAL_PORT_SECONDS = 31 * 86_400;

export const revealPortDeadline = (order: Pick<RevealPortOrder, 'sourceDeadline'>): number =>
  order.sourceDeadline + CROSS_J_LEG_MARGIN;

/** An order has no owner, so its content is its name: nobody can replace it, and sending it again changes nothing. */
export const revealPortOrderKey = (order: RevealPortOrder): string =>
  ethers.id([order.fullHash, order.partialRoot, order.sourceDeadline, order.source, order.target].join('|'));

const bytes32 = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) throw new Error(code);
  return value.toLowerCase();
};

const stackId = (value: unknown): string => {
  const stack = parseJurisdictionStackIdentity(value);
  if (!stack) throw new Error('TOWER_REVEAL_PORT_STACK_INVALID');
  return `stack:${stack.chainId}:${stack.depositoryAddress}`;
};

export const decodeRevealPortOrder = (value: unknown): RevealPortOrder => {
  const order = requireBoundaryRecord(value, 'TOWER_REVEAL_PORT_INVALID');
  requireExactBoundaryKeys(
    order, ['fullHash', 'partialRoot', 'sourceDeadline', 'source', 'target'], [], 'TOWER_REVEAL_PORT_FIELDS_INVALID',
  );
  const source = stackId(order['source']);
  const target = stackId(order['target']);
  if (source === target) throw new Error('TOWER_REVEAL_PORT_TWO_STACKS_REQUIRED');
  return {
    fullHash: bytes32(order['fullHash'], 'TOWER_REVEAL_PORT_FULL_HASH_INVALID'),
    partialRoot: bytes32(order['partialRoot'], 'TOWER_REVEAL_PORT_PARTIAL_ROOT_INVALID'),
    sourceDeadline: requireBoundaryInteger(order['sourceDeadline'], 'TOWER_REVEAL_PORT_DEADLINE_INVALID', 1),
    source,
    target,
  };
};

/** The order that covers this swap for the user its Target leg pays, or null when there is nothing a tower could do. */
export const revealPortOrderFor = (route: CrossJurisdictionSwapRoute, entityId: string): RevealPortOrder | null => {
  const { sourcePull, targetPull } = route;
  if (
    !sourcePull || !targetPull
    || route.target.counterpartyEntityId.toLowerCase() !== entityId.toLowerCase()
    || isCrossJurisdictionTerminalStatus(route.status)
    || sourcePull.deadline - Math.floor(route.createdAt / 1_000) > MAX_REVEAL_PORT_SECONDS
  ) return null;
  return decodeRevealPortOrder({
    fullHash: targetPull.fullHash,
    partialRoot: targetPull.partialRoot,
    sourceDeadline: sourcePull.deadline,
    source: route.source.jurisdiction,
    target: route.target.jurisdiction,
  });
};

/** What a tower can cover for these Entities: every live swap that pays one of them, by its order id. */
export const revealPortOrdersOf = (
  replicas: Iterable<Pick<EntityReplica, 'entityId' | 'state'>>,
): ReadonlyMap<string, RevealPortOrder> => {
  const orders = new Map<string, RevealPortOrder>();
  for (const { entityId, state } of replicas) {
    for (const route of state.crossJurisdictionSwaps?.values() ?? []) {
      const order = revealPortOrderFor(route, entityId);
      if (order) orders.set(route.orderId, order);
    }
  }
  return orders;
};
