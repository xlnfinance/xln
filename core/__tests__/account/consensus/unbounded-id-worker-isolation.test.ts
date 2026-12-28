import { afterEach, expect, test } from 'bun:test';
import { decodeAccountTx } from '../../../account/tx-validation';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { closeDevices } from '../../helpers/consensus/board-devices';
import { openPair, pay, submit } from '../../helpers/consensus/settlement-race';
import * as xln from '../../../runtime';

afterEach(closeDevices);

const workersBefore = process.env['XLN_TS_ACCOUNT_WORKERS'];
afterEach(() => {
  if (workersBefore === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
  else process.env['XLN_TS_ACCOUNT_WORKERS'] = workersBefore;
});

test('account tx-validation rejects oversized swap_cancel_request, swap_resolve, cross_pull_close, and htlc_resolve IDs with typed reject disposition', () => {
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
  test(`oversized peer swap_cancel_request offerId cannot poison worker pool or halt Runtime, workers=${workers}`, async () => {
    process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
    const pair = await openPair();
    const { left: peer, right: victim, devices, accounts } = pair;
    const beforeHeight = accounts()[1].currentHeight;

    // Peer injects an oversized 65,536-char swap_cancel_request inside a real P2P accountInput proposal envelope.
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

    // Victim Runtime stays alive and still commits subsequent honest work through the same worker pool.
    expect(accounts()[1].currentHeight).toBe(beforeHeight);
    await submit(victim, { type: 'chat', data: { from: victim.signer, message: 'alive' } });
    expect(victim.env.infrastructure!.operatorStatus).toBeUndefined();
  }, 60_000);
}
