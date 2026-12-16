/** Same-J peer orders must all be accepted. Match the independently recorded
 * Account proposal IDs on each worker before reporting a successful drain.
 * Settlement and bilateral ACKs are checked separately by the caller.
 */
import { createHash } from 'node:crypto';
import { safeStringify } from '../../../../protocol/serialization';
import type { HltPaymentOperationLedgerSnapshot } from '../../../../support/performance/account-delivery-trace';
import { readLaneHostPaymentOperationLedgers, type LaneRuntime } from './lane-runtimes';
import { acceptedSwapOfferIds } from '../settlement';
import type { SettlementAccountPair } from '../settlement-reader';

type LedgerLane = Readonly<{
  identity: Pick<LaneRuntime['identity'], 'entityId'>;
  hostIngress: Pick<LaneRuntime['hostIngress'], 'id'>;
}>;

type SameSwapPlan<Lane extends LedgerLane> = Readonly<{
  lanes: readonly Lane[];
  pairs: readonly SettlementAccountPair[];
  hubEntityId: string;
  rounds: number;
  expectedSubmittedOffers: number;
}>;

export type SameSwapOperationLedger = Readonly<{
  accounts: number;
  /** Distinct ledger endpoints. One OS process may have multiple workers. */
  hosts: number;
  accepted: number;
  repeatedObservations: number;
  offersHash: string;
}>;

const plannedOffers = ({ lanes, pairs, hubEntityId, rounds, expectedSubmittedOffers }: SameSwapPlan<LedgerLane>) => {
  if (!lanes.length || pairs.length !== lanes.length || !Number.isSafeInteger(rounds) || rounds < 1 ||
      expectedSubmittedOffers !== lanes.length * rounds) {
    throw new Error('HLT_SAME_LEDGER_PLAN_SIZE');
  }
  const accounts = new Set<string>();
  const hosts = new Set<string>();
  const expected = new Map<string, string>();
  for (const [index, { identity, hostIngress }] of lanes.entries()) {
    const pair = pairs[index];
    if (!hostIngress.id || !pair || pair.hubEntityId !== hubEntityId || pair.loadEntityId !== identity.entityId ||
        accounts.has(pair.loadEntityId) || pair.offerIds.length !== rounds) {
      throw new Error(`HLT_SAME_LEDGER_ACCOUNT:${index}`);
    }
    accounts.add(pair.loadEntityId);
    hosts.add(hostIngress.id);
    for (const id of pair.offerIds) {
      if (!id || expected.has(id)) throw new Error(`HLT_SAME_LEDGER_PLAN_ID:${id}`);
      expected.set(id, hostIngress.id);
    }
  }
  return { expected, hosts };
};

// Commit public traders and accepted order IDs, independent of worker
// sharding. The same digest is reproducible from the Hub's signed WAL.
export const sameSwapOffersHash = (
  offers: ReadonlyMap<string, Iterable<string>>,
): string => {
  const digest = createHash('sha256').update('xln.hlt.same-swap-proposals.v2\0');
  for (const trader of [...offers.keys()].sort()) {
    const ids = offers.get(trader);
    if (!ids) throw new Error('HLT_SAME_LEDGER_TRADER_MISSING');
    digest.update(safeStringify([trader, [...ids].sort()]));
  }
  return '0x' + digest.digest('hex');
};

export const assertSameSwapOperationLedger = (
  plan: SameSwapPlan<LedgerLane>,
  ledgers: Readonly<Record<string, HltPaymentOperationLedgerSnapshot>>,
): SameSwapOperationLedger => {
  const { expected, hosts } = plannedOffers(plan);
  if (Object.keys(ledgers).length !== hosts.size) throw new Error('HLT_SAME_LEDGER_HOST_COUNT');
  let accepted = 0;
  let repeatedObservations = 0;
  for (const host of hosts) {
    const ledger = ledgers[host];
    if (!ledger || !Object.hasOwn(ledgers, host)) throw new Error(`HLT_SAME_LEDGER_HOST_MISSING:${host}`);
    const ids = acceptedSwapOfferIds({ [host]: ledger });
    if (Object.keys(ledger.swapProposals.rejectionCodes).length) throw new Error('HLT_SAME_LEDGER_REJECTION_CODES');
    for (const id of ids) {
      if (expected.get(id) !== host) throw new Error(`HLT_SAME_LEDGER_UNEXPECTED_ID:${host}:${id}`);
      expected.delete(id);
    }
    // The recorder emits sorted unique IDs. A retransmission of the same
    // observation increments only the diagnostic counter, never throughput.
    accepted += ids.length;
    repeatedObservations += ledger.swapProposals.repeatedObservations;
  }
  if (expected.size) throw new Error(`HLT_SAME_LEDGER_MISSING_IDS:${expected.size}:${expected.keys().next().value}`);
  return {
    accounts: plan.lanes.length, hosts: hosts.size, accepted, repeatedObservations,
    offersHash: sameSwapOffersHash(new Map(plan.pairs.map(pair => [pair.loadEntityId, pair.offerIds]))),
  };
};

export const readSameSwapOperationLedger = async (plan: SameSwapPlan<LaneRuntime>): Promise<SameSwapOperationLedger> =>
  assertSameSwapOperationLedger(plan, await readLaneHostPaymentOperationLedgers(plan.lanes));
