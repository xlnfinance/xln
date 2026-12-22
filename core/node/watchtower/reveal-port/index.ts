import { ethers } from 'ethers';
import { isRevealBeneficiary, revealPortOrderOf, type RevealPortOrder } from '../../../extensions/cross-j/reveal-port';
import { parseJurisdictionStackIdentity } from '../../../jurisdiction/machine/jurisdiction-stack';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import type { EntityReplica } from '../../../entity/types';

/**
 * An order has no owner who could renew or withdraw it, so a tower keeps none for longer: the longest order, its two
 * days on Source, and a day for the difference of two clocks.
 */
export const MAX_REVEAL_PORT_SECONDS = 33 * 86_400;

export const bytes32 = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !ethers.isHexString(value, 32)) throw new Error(code);
  return value.toLowerCase();
};

const stackId = (value: unknown): string => {
  const stack = parseJurisdictionStackIdentity(value);
  if (!stack) throw new Error('TOWER_REVEAL_PORT_STACK_INVALID');
  return `stack:${stack.chainId}:${stack.depositoryAddress}`;
};

/** A wallet has one balance and one row of nonces on a chain, whatever stacks it serves there. */
export const chainIdOf = (stack: string): number => Number(stack.split(':')[1]);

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

/** What a tower can cover for these Entities: every open swap that pays one of them, by its order id. */
export const revealPortOrdersOf = (
  replicas: Iterable<Pick<EntityReplica, 'entityId' | 'state'>>,
): ReadonlyMap<string, RevealPortOrder> => {
  const orders = new Map<string, RevealPortOrder>();
  for (const { entityId, state } of replicas) {
    for (const route of state.crossJurisdictionSwaps?.values() ?? []) {
      const order = isRevealBeneficiary(route, entityId) ? revealPortOrderOf(route) : null;
      if (order && order.sourceDeadline <= Math.floor(route.createdAt / 1_000) + MAX_REVEAL_PORT_SECONDS) {
        orders.set(route.orderId, order);
      }
    }
  }
  return orders;
};
