import { afterEach, expect, test } from 'bun:test';
import { decodeAccountTx } from '../../../account/tx-validation';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { boardContracts, boardNetwork, closeDevices, createDeviceOn } from '../../helpers/consensus/board-devices';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { link, openPair, pay, settle, state, submit } from '../../helpers/consensus/settlement-race';
import * as xln from '../../../runtime';

afterEach(closeDevices);

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(() => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
});

test('account tx-validation rejects oversized IDs and invalid htlc_resolve fields with typed reject disposition', () => {
  const hugeId = 'a'.repeat(65_536);
  const cases = [
    { type: 'swap_cancel_request', data: { offerId: hugeId } },
    {
      type: 'swap_resolve',
      data: {
        offerId: hugeId, giveTokenId: 1, wantTokenId: 2,
        expectedRestingGiveAmount: 10n, giveAmount: 10n, wantAmount: 10n, feeAmount: 0n, cancelRemainder: false,
      },
    },
    { type: 'cross_pull_close', data: { pullId: hugeId, crossJurisdiction: {}, binary: '0x' } },
    { type: 'htlc_resolve', data: { lockId: hugeId, outcome: 'secret', secret: '0x11' } },
    { type: 'htlc_resolve', data: { lockId: '0x' + '11'.repeat(32), outcome: 'error', reason: 'r'.repeat(1_025) } },
    { type: 'htlc_resolve', data: { lockId: 123, outcome: 'secret', secret: '0x11' } },
    { type: 'htlc_resolve', data: { lockId: '0x' + '11'.repeat(32), outcome: 'bogus' } },
    { type: 'htlc_resolve', data: { lockId: 123, outcome: 'error' } },
    { type: 'htlc_resolve', data: { lockId: '0x' + '11'.repeat(32), outcome: 'error', reason: 99 } },
    { type: 'lending_close_request', data: { positionId: hugeId, hubEntityId: '0x' + '11'.repeat(32), lenderEntityId: '0x' + '22'.repeat(32) } },
  ];
  for (const item of cases) {
    let caught: unknown;
    try {
      decodeAccountTx(item, `TEST_${item.type.toUpperCase()}`);
    } catch (error) {
      caught = error;
    }
    expect(caught, item.type).toBeInstanceOf(FailureDispositionError);
    expect((caught as FailureDispositionError).disposition, item.type).toBe('reject');
  }
});

for (const workers of ['0', '1'] as const) {
  test(`oversized peer swap_cancel_request offerId cannot poison worker pool or halt Runtime (existing & new counterparty), workers=${workers}`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const pair = await openPair();
    const { left: peer, right: victim, accounts } = pair;
    const beforeHeight = accounts()[1].currentHeight;

    // 1. Existing counterparty injects an oversized 65,536-char swap_cancel_request inside a real P2P accountInput proposal envelope.
    const badTx = { type: 'swap_cancel_request' as const, data: { offerId: 'x'.repeat(65_536) } };
    const peerInfra = peer.env.infrastructure!;
    const dispatch = peerInfra.directEntityInputsDispatch!;
    let injected = false;
    peerInfra.directEntityInputsDispatch = (target, envelope, context) => dispatch(target, {
      ...envelope,
      entityInputs: envelope.entityInputs.map(input => ({
        ...input,
        entityTxs: input.entityTxs?.map(tx => {
          if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame' && tx.data.proposal?.frame && !injected) {
            injected = true;
            return {
              ...tx,
              data: {
                ...tx.data,
                proposal: {
                  ...tx.data.proposal,
                  frame: {
                    ...tx.data.proposal.frame,
                    accountTxs: [...tx.data.proposal.frame.accountTxs, badTx],
                  },
                },
              },
            };
          }
          return tx;
        }),
      })),
    }, context);
    await pay(peer, victim, 5n);
    expect(injected).toBe(true);
    peerInfra.directEntityInputsDispatch = dispatch;
    const outcome = await xln.processRuntime(victim.env, []).then(() => 'committed', (error: Error) => error.message);
    expect(outcome).toBe('committed');
    expect(victim.env.infrastructure!.operatorStatus).toBeUndefined();
    expect(accounts()[1].currentHeight).toBe(beforeHeight);

    // 2. Brand-new unknown counterparty sends a malformed/oversized accountInput directly into victim's queue.
    const strangerId = `0x${'ab'.repeat(32)}`;
    const victimAccountsBefore = state(victim).accounts.size;
    xln.enqueueRuntimeInput(victim.env, {
      entityInputs: [{
        entityId: victim.personal,
        signerId: victim.signer,
        entityTxs: [{
          type: 'accountInput',
          data: {
            kind: 'ack_frame',
            fromEntityId: strangerId,
            toEntityId: victim.personal,
            ack: { height: 0, stateHash: `0x${'00'.repeat(32)}`, disputeHanko: '0x00' },
            proposal: {
              frame: {
                parentFrameHash: 'genesis',
                height: 1,
                timestamp: victim.env.state.timestamp,
                accountTxs: [badTx],
              },
            },
          },
        } as never],
      }],
    });
    const strangerOutcome = await xln.processRuntime(victim.env, []).then(() => 'committed', (error: Error) => error.message);
    expect(strangerOutcome).toBe('committed');
    expect(victim.env.infrastructure!.operatorStatus).toBeUndefined();
    // No phantom genesis account may be left behind.
    expect(state(victim).accounts.has(strangerId)).toBe(false);
    expect(state(victim).accounts.size).toBe(victimAccountsBefore);

    // 3. Victim Runtime stays alive and executes a real subsequent Account lifecycle
    // (openAccount + extendCredit + directPayment) through the same worker pool.
    const friend = createDeviceOn('three', boardNetwork, boardContracts);
    xln.enqueueRuntimeInput(friend.env, {
      runtimeTxs: [createTestEntityImportRuntimeTx(friend.env, {
        entityId: friend.personal, signerId: friend.signer,
        data: { isProposer: true, config: {
          mode: 'proposer-based', threshold: 1n, validators: [friend.signer], shares: { [friend.signer]: 1n },
          jurisdiction: { ...boardNetwork, blockTimeMs: 1_000 },
        } },
      })],
      entityInputs: [],
    });
    await xln.processRuntime(friend.env, []);
    await submit(friend, { type: 'propose', data: { proposer: friend.signer, action: { type: 'collective_message', data: { message: 'Open' } } } });
    await link([victim, friend]);
    await submit(victim, { type: 'openAccount', data: {
      targetEntityId: friend.personal, disputeConfig: defaultAccountDisputeConfig(), tokenId: 1, creditAmount: 100n,
    } });
    await settle([victim, friend]);
    await submit(friend, { type: 'extendCredit', data: { counterpartyEntityId: victim.personal, tokenId: 1, amount: 100n } });
    await settle([victim, friend]);
    await pay(victim, friend, 3n);
    await settle([victim, friend]);
    expect(victim.env.infrastructure!.operatorStatus).toBeUndefined();
    expect(state(victim).accounts.get(friend.personal)!.currentHeight).toBeGreaterThanOrEqual(3);
    expect(state(friend).accounts.get(victim.personal)!.currentHeight).toBeGreaterThanOrEqual(3);
  }, 60_000);
}
