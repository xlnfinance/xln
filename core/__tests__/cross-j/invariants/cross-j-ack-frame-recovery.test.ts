import { expect, test } from 'bun:test';

import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { restoreOutboundAckPairs, selectMatchedCrossJAccountInputPairs } from '../../../runtime/delivery/topology/entity-routing';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import { createProposeAccountsNowInputs } from '../../../runtime/mempool/propose-accounts-now';
import type { EntityTx } from '../../../types/entity-tx';
import {
  AMOUNT,
  clear,
  committedPulls,
  createWire,
  dispatch,
  dispatchPair,
  extendCredit,
  incidentCount,
  receive,
  setup,
  uncommitted,
} from '../../helpers/consensus/cross-j-openings';

test.each(['one-leg', 'both-legs'] as const)(
  'CROSSJ-002: reconnect ACK-pair recovery restores atomic ack pair when %s carries ack_frame with bundled ack',
  async mode => {
    const { hub, user } = setup(0, AMOUNT, ['first']);
    const wire = createWire(hub.env, user.env);
    const lane = (from: typeof hub.env, to: typeof hub.env) => wire.lanes.find(l => l.from === from && l.to === to)!;
    await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
    await wire.settle();
    await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
    while (await wire.deliver(lane(hub.env, hub.env)));
    const outbound = lane(hub.env, user.env);
    const inbound = lane(user.env, hub.env);

    // User accepts the close pair and queues ordinary Account updates in the same frame,
    // bundling the close ACK(s) into kind:'ack_frame' retained inputs.
    await wire.run(user.env, [
      ...receive(outbound, dispatchPair(outbound)),
      { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] },
      ...(mode === 'both-legs'
        ? [{ entityId: user.target.id, signerId: user.target.signer, entityTxs: [extendCredit(hub.target.id)] }]
        : []),
    ]);

    // Simulate lost pre-reconnect outbound queue; peer-ready replay re-emits the retained inputs.
    inbound.queue.length = 0;
    user.env.pendingNetworkOutputs = [];
    await wire.run(user.env, createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
    const kinds = inbound.queue.flatMap(row => (row.entityTxs ?? []).flatMap(tx =>
      tx.type === 'accountInput' && accountInputAck(tx.data) ? [tx.data.kind] : [])).sort();
    expect(kinds).toEqual(mode === 'both-legs' ? ['ack_frame', 'ack_frame'] : ['ack', 'ack_frame']);

    const envelopes = dispatch(inbound);
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]!.atomicCrossJurisdictionPair?.phase).toBe('ack');
    expect(envelopes[0]!.entityInputs).toHaveLength(2);

    await wire.run(hub.env, receive(inbound, envelopes[0]!));
    await wire.settle();
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    expect(uncommitted(hub, user)).toEqual([]);
    expect(incidentCount(hub, user)).toEqual([0, 0]);
    for (const [self, peer] of [[user.source, hub.source], [hub.source, user.source]] as const) {
      const account = self.env.state.eReplicas.get(`${self.id}:${self.signer}`)!.state.accounts.get(peer.id)!;
      expect(account.state.deltas.get(1)?.rightCreditLimit).toBe(5n);
    }
    if (mode === 'both-legs') {
      for (const [self, peer] of [[user.target, hub.target], [hub.target, user.target]] as const) {
        const account = self.env.state.eReplicas.get(`${self.id}:${self.signer}`)!.state.accounts.get(peer.id)!;
        expect(account.state.deltas.get(1)?.rightCreditLimit).toBe(5n);
      }
    }
  },
);

test('CROSSJ-002: restoreOutboundAckPairs skips ack_frame carrying an active cross-j proposal pair', async () => {
  const { hub, user } = setup(0, 2n * AMOUNT, ['first', 'second']);
  const wire = createWire(hub.env, user.env);
  const lane = (from: typeof hub.env, to: typeof hub.env) => wire.lanes.find(l => l.from === from && l.to === to)!;
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  await wire.settle();

  // Close 'first' at the user so user retains real cross-j ACKs on both legs.
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  const outbound = lane(hub.env, user.env);
  const inbound = lane(user.env, hub.env);
  await wire.run(user.env, receive(outbound, dispatchPair(outbound)));
  const userAckOutputs = inbound.queue.map(row => validateDeliverableEntityInput({ ...row, runtimeId: hub.env.runtimeId! }));
  expect(userAckOutputs).toHaveLength(2);
  await wire.run(hub.env, receive(inbound, dispatchPair(inbound)));

  // Produce real cross-j proposal frames for closing 'second', and combine with user's real retained ACKs
  // to verify restoreOutboundAckPairs never stamps phase:'ack' onto an active cross-j proposal ack_frame.
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('second')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  const secondProposals = outbound.queue.flatMap(row => (row.entityTxs ?? []).flatMap(tx =>
    tx.type === 'accountInput' && accountInputProposal(tx.data) ? [accountInputProposal(tx.data)!] : []));
  expect(secondProposals).toHaveLength(2);
  const outputs = userAckOutputs.map((output, idx) => {
    const { atomicCrossJurisdictionPair: _stamped, ...unstamped } = output;
    const tx = unstamped.entityTxs![0] as Extract<EntityTx, { type: 'accountInput' }>;
    if (tx.data.kind !== 'ack') throw new Error('EXPECTED_ACK');
    return validateDeliverableEntityInput({
      ...unstamped,
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'ack_frame',
          fromEntityId: tx.data.fromEntityId,
          toEntityId: tx.data.toEntityId,
          domain: tx.data.domain,
          disputeConfig: tx.data.disputeConfig,
          watchSeed: tx.data.watchSeed,
          ack: tx.data.ack,
          proposal: secondProposals[idx]!,
        },
      }],
    });
  });

  restoreOutboundAckPairs(user.env, outputs);
  expect(outputs.every(output => output.atomicCrossJurisdictionPair === undefined)).toBe(true);

  // Sanity: without the cross-j proposal, the exact same unstamped ACKs ARE recovered.
  const ackOnly = userAckOutputs.map(({ atomicCrossJurisdictionPair: _stamped, ...unstamped }) =>
    validateDeliverableEntityInput(unstamped));
  restoreOutboundAckPairs(user.env, ackOnly);
  expect(ackOnly.every(output => output.atomicCrossJurisdictionPair?.phase === 'ack')).toBe(true);
});

test('CROSSJ-002: verified ancestor ACK pair at H-1 strips atomic marker; wrong hash or H-2 fails closed', async () => {
  const { hub, user } = setup(0, 3n * AMOUNT, ['first', 'second', 'third']);
  const wire = createWire(hub.env, user.env);
  const lane = (from: typeof hub.env, to: typeof hub.env) => wire.lanes.find(l => l.from === from && l.to === to)!;
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  await wire.settle();

  // Close 'first' and capture the user's real signed phase:'ack' envelope.
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  const outbound = lane(hub.env, user.env);
  const inbound = lane(user.env, hub.env);
  await wire.run(user.env, receive(outbound, dispatchPair(outbound)));
  const firstAckEnvelope = dispatchPair(inbound);
  expect(firstAckEnvelope.atomicCrossJurisdictionPair?.phase).toBe('ack');

  // Deliver the real ACK pair first, then advance BOTH Hub Accounts by one frame (closing 'second').
  await wire.run(hub.env, receive(inbound, firstAckEnvelope));
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('second')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  await wire.run(user.env, receive(outbound, dispatchPair(outbound)));
  await wire.run(hub.env, receive(inbound, dispatchPair(inbound)));

  // Re-deliver the original older signed ACK cohort (both legs now strictly immediate predecessor H-1).
  await wire.run(hub.env, receive(inbound, firstAckEnvelope));
  expect(incidentCount(hub, user)).toEqual([0, 0]);
  expect(committedPulls(hub, user)).toEqual([['third'], ['third'], ['third'], ['third']]);
  expect(uncommitted(hub, user)).toEqual([]);

  // Counterexample 1: tampering ack.frameHanko on an H-1 ancestor ACK must fail closed.
  const tamperedInputs = receive(inbound, structuredClone(firstAckEnvelope));
  const leg0 = tamperedInputs[0]?.entityTxs?.[0];
  if (leg0?.type === 'accountInput' && leg0.data.kind === 'ack') {
    leg0.data.ack.frameHanko = '0x' + '00'.repeat(65);
  } else {
    throw new Error('EXPECTED_ACK_LEG');
  }
  const selection = selectMatchedCrossJAccountInputPairs(hub.env, tamperedInputs);
  expect(selection.rejectedLegs.map(leg => leg.reason)).toEqual(['atomic-group-invalid', 'atomic-group-invalid']);

  // Counterexample 2: cryptographically VALID peer Hanko on the WRONG height (current frame's
  // hash/signature claimed at H-1) must fail closed via authoritative prevFrameHash binding.
  const hubAccount0 = hub.env.state.eReplicas.get(`${hub.source.id}:${hub.source.signer}`)!.state.accounts.get(user.source.id)!;
  const wrongPredInputs = receive(inbound, structuredClone(firstAckEnvelope));
  const predLeg = wrongPredInputs[0]?.entityTxs?.[0];
  if (predLeg?.type === 'accountInput' && predLeg.data.kind === 'ack') {
    predLeg.data.ack.frameHash = hubAccount0.currentFrame.stateHash;
    predLeg.data.ack.frameHanko = hubAccount0.counterpartyFrameHanko!;
  } else {
    throw new Error('EXPECTED_ACK_LEG');
  }
  const wrongPredSelection = selectMatchedCrossJAccountInputPairs(hub.env, wrongPredInputs);
  expect(wrongPredSelection.rejectedLegs.map(leg => leg.reason)).toEqual(['atomic-group-invalid', 'atomic-group-invalid']);

  // Counterexample 3 (R2 A4): advance one more frame (closing 'third') so firstAckEnvelope is now
  // at H-2 where AccountReplica holds no authoritative hash. Must fail closed instead of trusting Hanko alone.
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('third')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  await wire.run(user.env, receive(outbound, dispatchPair(outbound)));
  await wire.run(hub.env, receive(inbound, dispatchPair(inbound)));
  const hMinus2Inputs = receive(inbound, structuredClone(firstAckEnvelope));
  const hMinus2Selection = selectMatchedCrossJAccountInputPairs(hub.env, hMinus2Inputs);
  expect(hMinus2Selection.rejectedLegs.map(leg => leg.reason)).toEqual(['atomic-group-invalid', 'atomic-group-invalid']);
});

test('CROSSJ-002: restoreOutboundAckPairs skips duplicate ack_frame while a complete stamped ack pair is queued', async () => {
  const { hub, user } = setup(0, AMOUNT, ['first']);
  const wire = createWire(hub.env, user.env);
  const lane = (from: typeof hub.env, to: typeof hub.env) => wire.lanes.find(l => l.from === from && l.to === to)!;
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  await wire.settle();
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  const outbound = lane(hub.env, user.env);
  const inbound = lane(user.env, hub.env);

  await wire.run(user.env, [
    ...receive(outbound, dispatchPair(outbound)),
    { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] },
  ]);
  dispatch(inbound, false);
  await wire.run(user.env, createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
  const [pair, deferred] = dispatch(inbound, 'pair-only');
  expect(pair!.atomicCrossJurisdictionPair?.phase).toBe('ack');
  expect(deferred!.atomicCrossJurisdictionPair).toBeUndefined();
});
