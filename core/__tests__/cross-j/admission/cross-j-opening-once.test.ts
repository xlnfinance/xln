import { expect, test } from 'bun:test';

import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import { CROSS_J_ROUTE_RECHECK_MS, crossJOpeningEnd } from '../../../extensions/cross-j/deadlines';
import { commitEntityAccountCandidate } from '../../../entity/state/candidate-map';
import { computeCanonicalStateHashFromEnv } from '../../../node/storage/canonical-hash';
import { applyRuntimeInput, closeInfraDb, closeRuntimeDb } from '../../../runtime';
import { receivedOpeningLocks, refuseOpeningHalves } from '../../../runtime/delivery/topology/entity-routing';
import { createProposeAccountsNowInputs } from '../../../runtime/mempool/propose-accounts-now';
import type { RoutedEntityInput, RuntimeReplica } from '../../../runtime/types';
import type { SettlementWorkspace } from '../../../types/account';
import type { CrossJurisdictionOpeningRefusal } from '../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../types/entity-tx';
import { hankoEnvelope } from '../../helpers/consensus/hanko-envelope';
import { getTestAccountForWrite } from '../../helpers/cross-j';
import {
  AMOUNT, START, answers, committedPulls, createWire, dispatch, dispatchPair, extendCredit, incidentCount, receive, restart, setup,
  statusOf, uncommitted, wakeAt, type Lane, type Party, type Sides,
} from '../../helpers/consensus/cross-j-openings';
import { safeStringify } from '../../../protocol/serialization';

// A cross-network order opens with one half in each of two Accounts. The wallet answers both halves once: it signs both or
// refuses both, and nothing stays pending behind an order that did not open.

const stateOf = ({ env, id, signer }: Party) => env.state.eReplicas.get(`${id}:${signer}`)!.state;
const accountOf = (self: Party, peer: Party) => stateOf(self).accounts.get(peer.id)!;
const send = ({ id, signer }: Party, ...entityTxs: EntityTx[]): RoutedEntityInput => ({ entityId: id, signerId: signer, entityTxs });
const payment = (from: Party, to: Party, amount: bigint): RoutedEntityInput => send(from, {
  type: 'directPayment',
  data: { tokenId: 1, amount, deliveryMode: 'direct', targetEntityId: to.id, route: [from.id, to.id] },
});
/** What `self` gained in the Account since its start. */
const gained = (self: Party, peer: Party): bigint => {
  const { leftEntity, deltas } = accountOf(self, peer).state;
  const { offdelta } = deltas.get(1)!;
  return leftEntity === self.id ? offdelta : -offdelta;
};
const permitted = ({ source, target }: Sides['user']) =>
  [source, target].map(self => stateOf(self).crossJurisdictionAuthorizations?.has('first') ?? false);
const reasons = ({ source, target }: Sides['user']) =>
  [source, target].map(self => stateOf(self).crossJurisdictionSwaps?.get('first')?.openingRefusal);
const answeredBoth = ({ source, target }: Sides['user'], answer: 'signed' | 'refused') =>
  [source, target].map(({ id }) => `${answer}:${id}`).sort();
const openingEnd = ({ source }: Sides['user']) =>
  crossJOpeningEnd(stateOf(source).crossJurisdictionAuthorizations!.get('first')!);

/**
 * The pair of the order 'first' waits in `outbound`. Both Accounts committed a frame before it: a refusal signs that state
 * again, and an Account without one holds no money that could open an order. Both Runtimes also replay their journal.
 */
const openingInFlight = async ({ workers = 0, credit = AMOUNT, hubOwes = 0n, replay = workers === 0, ...options }: {
  workers?: number;
  /** What the user can spend on Source. */
  credit?: bigint;
  /** What the Hub owes the user on Target before the order. */
  hubOwes?: bigint;
  replay?: boolean;
  /** The most that the user lets the Hub owe on Target. */
  targetLimit?: bigint;
  userSeed?: string;
  userIsLeft?: { source: boolean; target?: boolean };
} = {}) => {
  const { hub, user } = setup(workers, 0n, ['first'], options);
  const twin = replay ? setup(0, 0n, ['first'], options) : undefined;
  const wire = createWire(hub.env, user.env, { hub: twin?.hub.env, user: twin?.user.env });
  const { lanes, run, deliver, settle } = wire;
  const lane = (from: RuntimeReplica, to: RuntimeReplica): Lane =>
    lanes.find(candidate => candidate.from === from && candidate.to === to)!;
  const inside = lane(hub.env, hub.env);
  const outbound = lane(hub.env, user.env);
  if (hubOwes > 0n) await run(hub.env, [payment(hub.target, user.target, hubOwes)]);
  else await run(user.env, [send(user.target, extendCredit(hub.target.id, 2n * AMOUNT))]);
  await settle();
  // Now the user gets the money, and the Hub presents the order.
  await run(hub.env, [send(hub.source, extendCredit(user.source.id, credit))]);
  const presented = () => outbound.queue.some(row => receivedOpeningLocks(row).length > 0);
  for (let round = 0; round < 20 && !presented(); round += 1) {
    for (const each of lanes) if (!presented()) await deliver(each);
    if (!presented()) await run(hub.env, [send(hub.source)]);
  }
  while (await deliver(inside));
  expect(outbound.queue.flatMap(receivedOpeningLocks).map(lock => lock.data.leg).sort()).toEqual(['source', 'target']);
  return { hub, user, ...wire, inside, outbound, inbound: lane(user.env, hub.env), own: lane(user.env, user.env) };
};
type World = Awaited<ReturnType<typeof openingInFlight>>;
type Settled = Pick<World, 'hub' | 'user' | 'run' | 'settle'>;

/** The Hub sends what it still has pending once more, as after a reconnect. */
const resend = ({ hub, user, run }: Settled) => run(hub.env, createProposeAccountsNowInputs(hub.env, user.env.runtimeId!));

const expectPaysBothWays = async ({ run, settle }: Settled, user: Party, hub: Party, hubFirst: boolean) => {
  const before = gained(user, hub);
  const back = hubFirst ? [hub, user] as const : [user, hub] as const;
  await run(back[0].env, [payment(back[0], back[1], 2n)]);
  await settle();
  await run(back[1].env, [payment(back[1], back[0], 1n)]);
  await settle();
  expect(gained(user, hub)).toBe(hubFirst ? before + 1n : before - 1n);
  expect(gained(hub, user)).toBe(-gained(user, hub));
};

/** Nothing of the order is left, the person has one reason, and both Accounts still pay both ways. */
const expectOver = async (world: Settled, reason: CrossJurisdictionOpeningRefusal) => {
  const { hub, user, run, settle } = world;
  await settle();
  expect(permitted(user)).toEqual([false, false]);
  expect(reasons(user)).toEqual([reason, reason]);
  expect(statusOf(user.env, 'first')).toEqual(['cancelled', 'cancelled']);
  expect(statusOf(hub.env, 'first')).toEqual(['cancelled', 'cancelled']);
  // The Hub does not present it again when it looks at its orders.
  await run(hub.env, [send(hub.source)]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  // A user without money needs the Hub's payment first, and a Hub at its limit the user's.
  await expectPaysBothWays(world, user.source, hub.source, true);
  await expectPaysBothWays(world, user.target, hub.target, false);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
};

const expectOpen = async ({ hub, user, settle }: Settled) => {
  await settle();
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first']));
  expect(uncommitted(hub, user)).toEqual([]);
  expect(permitted(user)).toEqual([false, false]);
  expect(reasons(user)).toEqual([undefined, undefined]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
};

// T1. The payment takes the height of the Source half at the Hub, and the half does not fit behind it any more. The Target
// half is signed already: it goes out once more, alone, and the wallet refuses it.
test.each([0, 1])('an order ends on both sides when the user spends the money while it opens, workers=%d', async workers => {
  const world = await openingInFlight({ workers });
  const { hub, user, run } = world;
  try {
    await run(user.env, [payment(user.source, hub.source, AMOUNT)]);
    await expectOver(world, 'no-money');
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});

// T2. The Hub already owes as much as the user allows. The order ends at once and waits for no repayment.
test.each([0, 1])('an order above the limit for the Hub is refused in both Accounts in one step, workers=%d', async workers => {
  const world = await openingInFlight({ workers, targetLimit: AMOUNT, hubOwes: AMOUNT });
  const { hub, user, deliver, outbound, inbound } = world;
  try {
    await deliver(outbound);
    expect(answers(inbound)).toEqual(answeredBoth(user, 'refused'));
    await expectOver(world, 'above-limit');
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});

// T3. The Hub never hears one of the two refusals. The half comes again alone, and it would fit now, but its order is over.
test('a half whose refusal was lost is refused again after the user raised the limit', async () => {
  const world = await openingInFlight({ targetLimit: AMOUNT, hubOwes: AMOUNT });
  const { hub, user, run, deliver, outbound, inbound } = world;
  await deliver(outbound);
  inbound.queue = inbound.queue.filter(row => row.entityId !== hub.target.id);
  expect(answers(inbound)).toEqual([`refused:${user.source.id}`]);
  await run(user.env, [send(user.target, {
    type: 'setAccountCreditPolicy',
    data: { counterpartyEntityId: hub.target.id, usdCreditLimitMinor: null, tokenHardLimits: { 1: 10n * AMOUNT } },
  })]);
  await expectOver(world, 'above-limit');
});

// T4.
test('both answers to a signed pair are lost: the pair comes again, its ACKs are repeated and the order opens', async () => {
  const world = await openingInFlight();
  const { user, deliver, outbound, inbound } = world;
  await deliver(outbound);
  expect(committedPulls(user)).toEqual([['first'], ['first']]);
  inbound.queue = [];
  await resend(world);
  await deliver(outbound);
  expect(answers(inbound)).toEqual(answeredBoth(user, 'signed'));
  await expectOpen(world);
});

// T5. The wallet decides in one Runtime step and answers in the next one, so a crash between them leaves the whole pair
// undecided, and a crash behind them leaves it answered whole.
test.each(['before', 'behind'] as const)('a crash %s the refusing step loses no answer and gives no half answer', async moment => {
  const world = await openingInFlight({
    targetLimit: AMOUNT, hubOwes: AMOUNT, replay: false, userSeed: `opening-once-${moment}-${process.pid}-${Date.now()}`,
  });
  const { hub, user, outbound, inbound } = world;
  try {
    const pair = receive(outbound, dispatchPair(outbound));
    if (moment === 'before') {
      const undecided = computeCanonicalStateHashFromEnv(user.env);
      const decided = await applyRuntimeInput(user.env, { runtimeTxs: [], entityInputs: pair });
      expect(decided.deferredEntityInputs).toHaveLength(2);
      expect([decided.appliedRuntimeInput.entityInputs, decided.entityOutbox]).toEqual([[], []]);
      expect(computeCanonicalStateHashFromEnv(user.env)).toBe(undecided);
    } else {
      await world.run(user.env, pair);
      expect(answers(inbound)).toEqual(answeredBoth(user, 'refused'));
      user.env.pendingNetworkOutputs = inbound.queue.splice(0);
    }
    await restart(user);
    const answered = moment === 'behind';
    expect(permitted(user)).toEqual([!answered, !answered]);
    expect(reasons(user)).toEqual(answered ? ['above-limit', 'above-limit'] : [undefined, undefined]);
    const wire = createWire(hub.env, user.env);
    const recovered = { hub, user, ...wire };
    if (answered) {
      const back = wire.lanes.find(({ from, to }) => from === user.env && to === hub.env)!;
      const envelopes = dispatch(back);
      expect(envelopes.flatMap(envelope => envelope.entityInputs)).toHaveLength(2);
      for (const envelope of envelopes) await wire.run(hub.env, receive(back, envelope));
    } else await resend(recovered);
    await expectOver(recovered, 'above-limit');
  } finally {
    await closeRuntimeDb(user.env);
    await closeInfraDb(user.env);
  }
}, 20_000);

// T6. The wallet signed a frame of its own while it was offline, and the pair that the Hub sent before it arrives late: first
// beside that frame, then behind the Hub's answer to it.
test.each(['opens', 'ends'] as const)('nothing of an old pair commits, and what follows it %s the order', async outcome => {
  const world = await openingInFlight();
  const { hub, user, run, deliver, outbound, inbound } = world;
  const old = dispatchPair(outbound);
  await run(user.env, [outcome === 'opens'
    ? send(user.source, extendCredit(hub.source.id)) : payment(user.source, hub.source, AMOUNT)]);
  const lateCopy = async () => {
    const before = answers(inbound);
    await run(user.env, receive(outbound, old));
    expect(committedPulls(user)).toEqual([[], []]);
    expect(permitted(user)).toEqual([true, true]);
    expect(answers(inbound)).toEqual(before);
  };
  await lateCopy();
  await deliver(inbound);
  // The Hub answers in Source, and in the same step it already sends the lone Target half that ends the order.
  const behind = outbound.queue.filter(row => row.entityId === user.target.id);
  outbound.queue = outbound.queue.filter(row => row.entityId === user.source.id);
  await deliver(outbound);
  await lateCopy();
  outbound.queue.push(...behind);
  await (outcome === 'opens' ? expectOpen(world) : expectOver(world, 'no-money'));
});

// T7. A dishonest wallet signs the lock of its own money and refuses the one of the Hub's money.
test('a wallet that refuses only Target gets its Source lock back and nothing else', async () => {
  const world = await openingInFlight({ replay: false });
  const { hub, user, run, deliver, settle, inside, outbound, inbound } = world;
  // The same wallet at the same moment, for its refusal of Target.
  const refusing = await openingInFlight({ replay: false });
  const pair = receive(outbound, dispatchPair(outbound));
  const targetBefore = stateOf(user.target).accounts;
  await run(user.env, pair);
  await refusing.run(refusing.user.env, pair.filter(half => half.entityId === user.target.id)
    .map(half => refuseOpeningHalves(half, () => 'refused')));
  expect(answers(refusing.inbound)).toEqual([`refused:${user.target.id}`]);
  // It forgets that it signed Target, and tells the Hub so before it hands over its signature for Source.
  stateOf(user.target).accounts = targetBefore;
  const signedSource = inbound.queue.filter(row => row.entityId === hub.source.id)
    .map(({ atomicCrossJurisdictionPair: _pair, ...row }) => row);
  inbound.queue = refusing.inbound.queue;
  await deliver(inbound);
  while (await deliver(inside));
  inbound.queue = signedSource;
  await settle();

  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(statusOf(hub.env, 'first')).toEqual(['cancelled', 'cancelled']);
  expect([gained(hub.source, user.source), gained(hub.target, user.target)]).toEqual([0n, 0n]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
  await expectPaysBothWays(world, user.source, hub.source, false);
});

// T8. The user signs a frame in both Accounts while the pair is on its way. LEFT wins the height.
test.each([[true, true], [true, false], [false, true], [false, false]])(
  'a half that lost its height still opens the order, user LEFT in Source %s and in Target %s', async (source, target) => {
    const world = await openingInFlight({ userIsLeft: { source, target } });
    const { hub, user, run } = world;
    await run(user.env, [
      send(user.source, extendCredit(hub.source.id)), send(user.target, extendCredit(hub.target.id, 3n * AMOUNT)),
    ]);
    await expectOpen(world);
  },
);

// T9.
test('an order opens behind ten payments in a row, and both Accounts keep paying', async () => {
  const world = await openingInFlight({ credit: AMOUNT + 10n });
  const { hub, user, run, deliver, lanes } = world;
  for (let paid = 0; paid < 10; paid += 1) {
    await run(user.env, [payment(user.source, hub.source, 1n)]);
    for (const lane of lanes) await deliver(lane);
  }
  await expectOpen(world);
  expect(gained(hub.source, user.source)).toBe(10n);
  await expectPaysBothWays(world, user.source, hub.source, true);
  await expectPaysBothWays(world, user.target, hub.target, false);
});

/** The user's Source Account is reserved for a settlement that both sides signed, or the settlement is over again. */
const holdSettlement = async (
  self: Party, peer: Party, workspace: Omit<SettlementWorkspace, 'workspaceHash'> | undefined,
): Promise<void> => {
  const state = stateOf(self);
  const { state: account } = getTestAccountForWrite(state, peer.id);
  if (workspace) account.settlementWorkspace = { ...workspace, workspaceHash: createSettlementWorkspaceHash(account, workspace) };
  else delete account.settlementWorkspace;
  state.accounts = commitEntityAccountCandidate(state.accounts);
  // No Account frame made this change, so the Account workers must read the Account again.
  await self.env.accountAuthorityEntityStageProvider?.forgetAccounts?.({ entityId: self.id, signerId: self.signer });
};
/** Complete, as the executor holds it before its submission: whoever loads an Account refuses any other form. */
const SIGNED_SETTLEMENT: Omit<SettlementWorkspace, 'workspaceHash'> = {
  ops: [{ type: 'c2r', tokenId: 1, amount: 1n }], revision: 1, status: 'ready_to_submit',
  lastModifiedByLeft: true, executorIsLeft: false, createdAt: START, lastUpdatedAt: START, nonceAtSign: 1,
  settlementHash: `0x${'5e'.repeat(32)}`, leftHanko: hankoEnvelope('12'), compiledDiffs: [], compiledForgiveDebts: [],
  postSettlementDisputeProof: {
    disputeHash: `0x${'5f'.repeat(32)}`, proofBodyHash: `0x${'60'.repeat(32)}`, nonce: 2, proposerIsLeft: true,
    leftHanko: hankoEnvelope('34'), rightHanko: hankoEnvelope('56'),
  },
};

// T12. A signature above the nonce of the settlement would let the user settle and then dispute with the old balances.
test.each(['ends', 'outlasts the day of the order'] as const)('nothing is signed beside a signed settlement in Source, which %s', async settlement => {
  const world = await openingInFlight({ replay: false });
  const { hub, user, run, settle, deliver, outbound, inbound } = world;
  const end = openingEnd(user);
  await holdSettlement(user.source, hub.source, SIGNED_SETTLEMENT);
  await deliver(outbound);
  expect(answers(inbound)).toEqual([]);
  expect(committedPulls(user)).toEqual([[], []]);
  expect(permitted(user)).toEqual([true, true]);
  if (settlement === 'ends') {
    await holdSettlement(user.source, hub.source, undefined);
    await resend(world);
    await expectOpen(world);
    return;
  }
  await wakeAt(run, [hub.env, user.env], end);
  await settle();
  expect(permitted(user)).toEqual([false, false]);
  expect(reasons(user)).toEqual(['too-late', 'too-late']);
  // Target is free while Source still waits for its settlement.
  await expectPaysBothWays(world, user.target, hub.target, false);
  expect(uncommitted(hub, user)).toEqual(['cross_pull_lock']);
  await holdSettlement(user.source, hub.source, undefined);
  await resend(world);
  await expectOver(world, 'too-late');
});

// T14. The user is RIGHT in Target, where a frame of the Hub would win the height of its payment.
test('a late copy of a refused half is refused with the same signature and takes no payment back', async () => {
  const world = await openingInFlight({ targetLimit: AMOUNT, hubOwes: AMOUNT, userIsLeft: { source: true, target: false } });
  const { hub, user, run, deliver, settle, outbound, inbound } = world;
  const refusals = () => inbound.queue.flatMap(row => row.entityTxs ?? [])
    .flatMap(tx => tx.type === 'accountInput' && tx.data.kind === 'dispute' ? [safeStringify(tx.data.disputeHanko)] : []).sort();
  const envelope = dispatchPair(outbound);
  await run(user.env, receive(outbound, envelope));
  const first = refusals();
  expect(first).toHaveLength(2);
  await settle();
  await run(user.env, [payment(user.target, hub.target, 1n)]);
  const signed = accountOf(user.target, hub.target).pendingFrame!.stateHash;
  // The Hub commits the payment. Its ACK is still on the way when the copy arrives.
  await deliver(inbound);
  await run(user.env, receive(outbound, envelope));
  expect(refusals()).toEqual(first);
  expect(accountOf(user.target, hub.target).pendingFrame?.stateHash).toBe(signed);
  await settle();
  expect(gained(user.target, hub.target)).toBe(AMOUNT - 1n);
  await expectOver(world, 'above-limit');
});

// T15. No answer would ever tell the person, so the permission ends with its day.
const neverPresented = () => {
  // The user has no money on Source, so the Hub waits with this order.
  const sides = setup(0, 0n, ['first']);
  return { ...sides, ...createWire(sides.hub.env, sides.user.env) };
};
test.each(['never', 'a day late'] as const)('a permission ends with its day when the Hub presents the order %s', async presented => {
  const world = presented === 'never' ? neverPresented() : await openingInFlight();
  const { hub, user, run, deliver, settle, lanes } = world;
  const lane = (from: RuntimeReplica, to: RuntimeReplica): Lane => lanes.find(each => each.from === from && each.to === to)!;
  const [outbound, inbound, own] = [lane(hub.env, user.env), lane(user.env, hub.env), lane(user.env, user.env)] as const;
  const late = presented === 'never' ? undefined : dispatchPair(outbound);
  const end = openingEnd(user);
  await wakeAt(run, [hub.env, user.env], end - 1);
  await settle();
  expect(permitted(user)).toEqual([true, true]);

  await wakeAt(run, [user.env, hub.env], end);
  while (await deliver(own));
  expect(permitted(user)).toEqual([false, false]);
  expect(reasons(user)).toEqual(['too-late', 'too-late']);
  if (late) {
    await run(user.env, receive(outbound, late));
    expect(answers(inbound)).toEqual(answeredBoth(user, 'refused'));
    await expectOver(world, 'too-late');
  }
  await settle();
  expect(reasons(user)).toEqual(['too-late', 'too-late']);

  // The person had one more day to read it.
  await wakeAt(run, [hub.env, user.env], end + CROSS_J_ROUTE_RECHECK_MS);
  await settle();
  expect(statusOf(hub.env, 'first')).toEqual([undefined, undefined]);
  expect(statusOf(user.env, 'first')).toEqual([undefined, undefined]);
  expect(permitted(user)).toEqual([false, false]);
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
});
