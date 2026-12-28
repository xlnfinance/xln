import { afterEach, expect, test } from 'bun:test';
import * as xln from '../../../runtime';
import type { EntityTx } from '../../../types/entity-tx';
import { closeDevices } from '../../helpers/consensus/board-devices';
import { openPair, pay, settle, state, submit, type Pair } from '../../helpers/consensus/settlement-race';

afterEach(closeDevices);

type AccountInputTx = Extract<EntityTx, { type: 'accountInput' }>;
const proposalOf = (tx: EntityTx): AccountInputTx | null =>
  tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? tx : null;

const without = (tx: AccountInputTx, field: 'watchSeed' | 'ack'): AccountInputTx => {
  const { [field]: _dropped, ...data } = tx.data as Record<string, unknown>;
  return { type: 'accountInput', data } as AccountInputTx;
};

/**
 * PEER owns its Runtime, so it chooses the bytes that leave it. Here it sends the frame that it signed once in two wire
 * forms, in one envelope, through the production P2P entry of VICTIM.
 */
const sendTwice = ({ left: peer }: Pair, field: 'watchSeed' | 'ack'): { copies: () => number } => {
  const infrastructure = peer.env.infrastructure!;
  const dispatch = infrastructure.directEntityInputsDispatch!;
  let copies = 0;
  infrastructure.directEntityInputsDispatch = (target, envelope, context) => dispatch(target, {
    ...envelope,
    entityInputs: envelope.entityInputs.map(input => ({
      ...input,
      entityTxs: input.entityTxs?.flatMap(tx => {
        const proposal = proposalOf(tx);
        if (!proposal || copies > 0) return [tx];
        expect(Object.keys(proposal.data)).toContain(field);
        copies = 2;
        return [proposal, without(proposal, field)];
      }),
    })),
  }, context);
  return { copies: () => copies };
};

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(() => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
});

for (const field of ['watchSeed', 'ack'] as const) for (const workers of ['0', '1', undefined]) {
  test(`a peer that sends one signed frame with and without ${field} cannot stop the Runtime, workers ${workers ?? 'default'}`, async () => {
    if (workers === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
    else process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const pair = await openPair();
    const { left: peer, right: victim, devices, accounts } = pair;
    expect(victim.env.accountAuthorityExecutionMode).toBe(workers === '0' ? undefined : 'cutover');
    // An open frame of VICTIM makes the next frame of PEER carry an ACK.
    if (field === 'ack') await pay(victim, peer, 3n);
    const height = accounts()[1].currentHeight;
    const sent = sendTwice(pair, field);
    await pay(peer, victim, 5n);
    expect(sent.copies()).toBe(2);
    const queued = victim.env.runtimeMempool!.entityInputs.flatMap(input => input.entityTxs ?? []).filter(proposalOf);
    expect(queued.length).toBe(2);

    // The next step of the production loop.
    const outcome = await xln.processRuntime(victim.env, []).then(() => 'committed', (error: Error) => error.message);
    console.log('OUTCOME', field, workers, outcome, victim.env.infrastructure!.operatorStatus, victim.env.infrastructure!.lifecyclePhase);
    expect({ outcome, operatorStatus: victim.env.infrastructure!.operatorStatus }).toEqual({ outcome: 'committed', operatorStatus: undefined });

    await settle(devices);
    expect(accounts()[1].currentHeight).toBe(height + (field === 'ack' ? 2 : 1));
    expect(accounts()[0].currentFrame.stateHash).toBe(accounts()[1].currentFrame.stateHash);
    expect(accounts().map(account => account.pendingFrame)).toEqual([undefined, undefined]);
    // The Runtime still serves its owner.
    await submit(victim, { type: 'chat', data: { from: victim.signer, message: 'alive' } });
    await pay(peer, victim, 1n);
    await settle(devices);
    expect(state(victim).accounts.get(peer.personal)!.currentFrame.stateHash).toBe(accounts()[0].currentFrame.stateHash);
  }, 60_000);
}

for (const workers of ['0', '1'] as const) {
  test(`[refuseStaleFrame(H+1), duplicateFrame(H)] in one Entity frame cannot halt the Runtime, workers ${workers}`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const pair = await openPair();
    const { left: peer, right: victim, devices, accounts } = pair;
    // Ensure victim proposed the last frame H so victim.lastOutboundAckFrame is undefined.
    await pay(victim, peer, 1n);
    await settle(devices);
    const victimAcc = state(victim).accounts.get(peer.personal)!;
    const height = victimAcc.currentHeight;
    expect(victimAcc.lastOutboundAckFrame).toBeUndefined();
    const peerHankoForH = victimAcc.counterpartyFrameHanko!;
    expect(peerHankoForH).toBeDefined();
    const frameH = structuredClone(victimAcc.currentFrame);

    // Capture a real signed HTLC proposal from peer without delivering it yet.
    const captured: AccountInputTx[] = [];
    const infrastructure = peer.env.infrastructure!;
    const dispatch = infrastructure.directEntityInputsDispatch!;
    infrastructure.directEntityInputsDispatch = (target, envelope, context) => {
      for (const input of envelope.entityInputs) {
        for (const tx of input.entityTxs ?? []) {
          const proposal = proposalOf(tx);
          if (proposal) captured.push(proposal);
        }
      }
      return {
        outcome: 'delivered',
        code: 'DELIVERED',
        retryable: false,
        fatal: false,
        terminal: false,
      } as ReturnType<typeof dispatch>;
    };
    const lendingOfferTx: EntityTx = {
      type: 'lendingOffer',
      data: {
        positionId: 'lend-1111111111111111',
        hubEntityId: victim.personal,
        tokenId: 1,
        amount: 1n,
        termId: 'demand',
        interestBps: 500,
      },
    };
    await submit(peer, lendingOfferTx);
    await xln.processRuntime(peer.env, []);
    infrastructure.directEntityInputsDispatch = dispatch;
    const realStaleTx = captured[0];
    expect(realStaleTx).toBeDefined();
    if (!realStaleTx) throw new Error('TEST_REAL_STALE_PROPOSAL_MISSING');

    // Advance wall clock by 60s (> ACCOUNT_NETWORK_ALLOWANCE_MS) so inspectClockPricedTx triggers
    // ACCOUNT_CLOCK_BACKDATED_FOR_TERMS (disposition: 'stale') -> refuseStaleFrame -> carryRefusalInAck,
    // minting an unsigned lastOutboundAckFrame at height === startHeight, followed immediately
    // by a duplicate copy of committed frame H in the exact same Entity frame.
    const realDateNow = Date.now;
    const futureNow = realDateNow() + 60_000;
    Date.now = () => futureNow;
    try {
      const dupTx: AccountInputTx = {
        type: 'accountInput',
        data: {
          kind: 'ack_frame',
          fromEntityId: peer.personal,
          toEntityId: victim.personal,
          domain: structuredClone(victimAcc.state.domain),
          disputeConfig: structuredClone(victimAcc.state.disputeConfig),
          proposal: { frame: frameH, frameHanko: peerHankoForH },
        },
      };
      xln.enqueueRuntimeInput(victim.env, {
        runtimeTxs: [],
        entityInputs: [{ entityId: victim.personal, signerId: victim.signer, entityTxs: [realStaleTx, dupTx] }],
      });
      const outcome = await xln.processRuntime(victim.env, []).then(() => 'committed', (error: Error) => error.message);
      expect({ outcome, operatorStatus: victim.env.infrastructure!.operatorStatus }).toEqual({
        outcome: 'committed',
        operatorStatus: undefined,
      });
      const afterAcc = state(victim).accounts.get(peer.personal)!;
      expect(afterAcc.currentHeight).toBe(height);
      expect(afterAcc.lastOutboundAckFrame?.height).toBe(height);
      expect(Boolean(afterAcc.lastOutboundAckFrame?.response.ack.frameHanko)).toBe(true);
      void accounts;
    } finally {
      Date.now = realDateNow;
    }
  }, 60_000);
}
