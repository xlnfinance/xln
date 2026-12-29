import { expect, test } from 'bun:test';

import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { getInboundAccountProposalPreRejectError } from '../../../entity/account/inbound-pre-reject';
import {
  buildPreparedCrossJurisdictionRoute, cloneCrossJurisdictionRoute, withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import {
  AMOUNT, START, clear, committedPulls, createWire, incidentCount, setup, sourceJ, targetJ, type Party,
} from '../../helpers/consensus/cross-j-openings';
import { getTestAccountForWrite, jref } from '../../helpers/cross-j';

const leg = (user: Party, hub: Party, stack: typeof sourceJ, amount: bigint, userPays: boolean) => ({
  jurisdiction: jref(stack), tokenId: 1, amount,
  entityId: (userPays ? user : hub).id, counterpartyEntityId: (userPays ? hub : user).id,
});

// A client that somebody changed: beside its honest answer it signs two locks with a ladder that only it can open.
test.each([
  ['the Hub keeps its role', 0], ['the client calls itself the Hub', 0],
  ['the Hub keeps its role', 1], ['the client calls itself the Hub', 1],
  ['the locks say that they are refused', 0],
] as const)('a Hub signs no lock that its client opens: %s, workers=%d', async (mode, workers) => {
  const { hub, user } = setup(workers, 4n * AMOUNT, ['honest']);
  try {
    const reversed = mode === 'the client calls itself the Hub';
    const [asUser, asHub] = reversed ? [hub, user] : [user, hub];
    const forged = buildPreparedCrossJurisdictionRoute(withCanonicalCrossJurisdictionRouteHash({
      orderId: 'forged',
      sourceSignerId: asUser.source.signer, sourceHubSignerId: asHub.source.signer,
      targetHubSignerId: asHub.target.signer, targetSignerId: asUser.target.signer,
      // Whatever the roles, the Hub pays a thousand times what it gets.
      source: leg(asUser.source, asHub.source, sourceJ, reversed ? AMOUNT : 1n, true),
      target: leg(asUser.target, asHub.target, targetJ, reversed ? 1n : AMOUNT, false),
      status: 'intent', createdAt: START, updatedAt: START,
    }), { runtimeSeed: 'known to the client only', now: START });
    for (const side of ['source', 'target'] as const) {
      const { state } = user.env.state.eReplicas.get(`${user[side].id}:${user[side].signer}`)!;
      state.crossJurisdictionAuthorizations!.set('forged', cloneCrossJurisdictionRoute({ ...forged, status: 'intent' }));
      getTestAccountForWrite(state, hub[side].id).mempool.push({
        type: 'cross_pull_lock', data: { leg: side, route: cloneCrossJurisdictionRoute({ ...forged, status: 'resting' }) },
      });
    }
    const { lanes, run, deliver, settle } = createWire(hub.env, user.env);
    const lane = (from: typeof hub.env, to: typeof hub.env) => lanes.find(row => row.from === from && row.to === to)!;
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
    while (await deliver(lane(hub.env, hub.env)));
    await deliver(lane(hub.env, user.env));
    const answers = lane(user.env, hub.env).queue;
    const bundled = answers.flatMap(({ entityTxs = [] }) => entityTxs).flatMap(tx =>
      tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data] : []);
    expect(bundled.flatMap(({ proposal }) => proposal.frame.accountTxs).map(tx => tx.type))
      .toEqual(['cross_pull_lock', 'cross_pull_lock']);
    const { state: before } = hub.env.state.eReplicas.get(`${hub.source.id}:${hub.source.signer}`)!;
    const [lockInput] = bundled.filter(({ toEntityId }) => toEntityId === hub.source.id);
    const judge = (permittedBefore: boolean, permittedNow: boolean) => {
      const at = (permitted: boolean) => ({
        ...before, crossJurisdictionAuthorizations: new Map(permitted ? [['forged', forged] as const] : []),
      });
      return getInboundAccountProposalPreRejectError(
        at(permittedNow), before.accounts.get(user.source.id)!, lockInput!, undefined, undefined, undefined, at(permittedBefore),
      );
    };
    // The workers see only the state from before the frame, so a permission given or taken by the same frame refuses too.
    expect([judge(true, true), judge(false, true), judge(true, false)]).toEqual([
      undefined, 'CROSS_J_OPENING_NOT_PERMITTED:forged', 'CROSS_J_OPENING_NOT_PERMITTED:forged',
    ]);
    // The first input of an unknown peer is judged before any worker runs, so a burst of them leaves the queue at once.
    const known = before.accounts.get(user.source.id)!;
    let dispatched = -1;
    const host: Parameters<typeof runAccountAuthorityEntityStage>[0] = {};
    await runAccountAuthorityEntityStage(host, {
      ownerEntityId: hub.source.id, ownerSignerId: hub.source.signer, deferProposal: false,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
      provider: {
        executeAccountInboundBatch: async ({ requests }: { requests: unknown[] }) => { dispatched = requests.length; return []; },
        discardEntityFrameAttempt: async () => {},
      } as never,
    }, async () => {
      const stage = host.accountAuthorityEntityStage!;
      await stage.beginEntityAccountFrame({
        ownerEntityId: hub.source.id, entityState: before, entityTxs: [{ type: 'accountInput', data: lockInput! }],
        accounts: new Map(), accountForWrite: () => undefined, entityTimestamp: START, finalizedJHeight: 0,
        createInboundAccount: () => ({ account: { ...known, currentHeight: 0 }, clauseEvaluator: '' }),
      } as never);
      expect([dispatched, stage.refusedAccountInputs().has(lockInput)]).toEqual([0, true]);
    });
    if (mode === 'the locks say that they are refused') for (const input of bundled) input.openingRefusal = 'invalid';
    await settle();
    expect(committedPulls(hub).flat()).not.toContain('forged');
    // The Hub goes on: its other work still commits.
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('honest')] }]);
    await settle();
    expect(committedPulls(hub).flat()).not.toContain('forged');
    expect(incidentCount(hub)[0]).toBeLessThanOrEqual(1);
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});
