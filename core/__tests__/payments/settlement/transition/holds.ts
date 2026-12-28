import { expect } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { compileOps } from '../../../../protocol/settlement/operations';
import { createDefaultDelta } from '../../../../account/state/delta';
import { makeAccount } from '../../../helpers/cross-j';
import { transition, TEST_CLAUSE_EVALUATOR } from '../../../helpers/consensus/settlement-transition';
import { LEFT, RIGHT, applyFinalizedAccountJEvents, putDelta, upsert, signedWorkspaceAccount } from './fixtures';

export function registerHolds(test: typeof import('bun:test').test): void {
  test('a multi-token update plans on owned leaves and publishes old-release/new-add atomically', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    const token2 = createDefaultDelta(2);
    token2.collateral = 100n;
    token2.leftCreditLimit = 100n;
    token2.rightCreditLimit = 100n;
    const unrelated = createDefaultDelta(3);
    unrelated.leftHold = 9n;
    unrelated.rightHold = 8n;
    putDelta(account, token2);
    putDelta(account, unrelated);

    const first = await upsert(account, {
      revision: 1,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 3n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 2n,
          collateralDiff: -2n,
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const firstHash = account.state.settlementWorkspace?.workspaceHash;
    expect(firstHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(account.state.deltas.get(1)?.leftHold).toBe(3n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(2n);

    const invalid = await upsert(account, {
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 1n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 10n ** 31n,
          collateralDiff: -(10n ** 31n),
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: true,
    });

    expect(invalid.ok).toBe(false);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(firstHash);
    expect(account.state.settlementWorkspace?.revision).toBe(1);
    expect(account.state.deltas.get(1)?.leftHold).toBe(3n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(2n);
    expect(account.state.deltas.get(3)?.leftHold).toBe(9n);
    expect(account.state.deltas.get(3)?.rightHold).toBe(8n);

    const valid = await upsert(account, {
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [
        { type: 'c2r', tokenId: 1, amount: 1n },
        {
          type: 'rawDiff',
          tokenId: 2,
          leftDiff: 0n,
          rightDiff: 4n,
          collateralDiff: -4n,
          ondeltaDiff: 0n,
        },
      ],
      executorIsLeft: true,
    });

    expect(valid.ok).toBe(true);
    expect(account.state.settlementWorkspace?.revision).toBe(2);
    expect(account.state.settlementWorkspace?.workspaceHash).not.toBe(firstHash);
    expect(account.state.settlementWorkspace?.lastModifiedByLeft).toBe(true);
    expect(account.state.deltas.get(1)?.leftHold).toBe(1n);
    expect(account.state.deltas.get(2)?.rightHold).toBe(4n);
    expect(account.state.deltas.get(3)?.leftHold).toBe(9n);
    expect(account.state.deltas.get(3)?.rightHold).toBe(8n);
  });

  test('submit requires the elected executor and exact workspace hash, then releases only workspace holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    putDelta(account, { ...account.state.deltas.get(1)!, rightHold: 7n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
    const compiled = compileOps(account.state.settlementWorkspace!.ops, true);
    account.state.settlementWorkspace!.compiledDiffs = compiled.diffs;
    account.state.settlementWorkspace!.compiledForgiveDebts = compiled.forgiveDebts;
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'41'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'42'.repeat(32)}`,
      proofBodyHash: `0x${'43'.repeat(32)}`,
      nonce: 2,
      proposerIsLeft: true,
    };
    account.state.settlementWorkspace!.status = 'ready_to_submit';

    const wrongSide = await applyAccountTxToMutableReplica(account, transition({
      kind: 'submit',
      revision: 1,
      workspaceHash,
    }), true, 2_000);
    expect(wrongSide.ok).toBe(false);
    expect(account.state.settlementWorkspace?.status).toBe('ready_to_submit');
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(7n);

    const submitted = await applyAccountTxToMutableReplica(account, transition({
      kind: 'submit',
      revision: 1,
      workspaceHash,
    }), false, 2_001);
    expect(submitted.ok).toBe(true);
    expect(account.state.settlementWorkspace?.status).toBe('submitted');
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(7n);
  });

  test('clear derives releases from the exact active workspace and removes it atomically', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    const mismatched = await applyAccountTxToMutableReplica(account, transition({
      kind: 'clear',
      revision: 1,
      workspaceHash: `0x${'ff'.repeat(32)}`,
    }), false, 2_000);
    expect(mismatched.ok).toBe(false);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    const cleared = await applyAccountTxToMutableReplica(account, transition({
      kind: 'clear',
      revision: 1,
      workspaceHash,
    }), false, 2_001);
    expect(cleared.ok).toBe(true);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('a finalized disputed Account permanently rejects financial Account txs', async () => {
    const account = await signedWorkspaceAccount(10);
    const beforeOffdelta = account.state.deltas.get(1)?.offdelta;

    const payment = await applyAccountTxToMutableReplica(account, {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [LEFT, RIGHT],
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        deliveryMode: 'direct',
      },
    }, true, 2_000);
    expect(payment.ok).toBe(false);
    expect(payment.ok ? undefined : payment.rejection.message).toBe('SETTLEMENT_SIGNED_ACCOUNT_FROZEN:direct_payment');
    expect(payment.ok ? undefined : payment.rejection).toMatchObject({
      kind: 'settlement_signed_account_frozen',
      txType: 'direct_payment',
    });
    expect(account.state.deltas.get(1)?.offdelta).toBe(beforeOffdelta);

    account.status = 'disputed';
    const finalizedNonce = account.state.jNonce;
    const afterFinality = await applyAccountTxToMutableReplica(account, {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 1n,
        route: [LEFT, RIGHT],
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        deliveryMode: 'direct',
      },
    }, true, 2_001);
    expect(afterFinality.ok).toBe(false);
    expect(afterFinality.ok ? undefined : afterFinality.rejection.message).toBe('ACCOUNT_CLOSED_FOR_DISPUTE:status=disputed;tx=direct_payment');
    expect(account.status).toBe('disputed');
    expect(account.state.jNonce).toBe(finalizedNonce);
  });

  test('AccountSettled finality wins a submit retry race by releasing exact workspace holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, rightHold: 6n });
    const first = await upsert(account, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    });
    expect(first.ok).toBe(true);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'51'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'52'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 2,
    };

    applyFinalizedAccountJEvents(account, RIGHT, [{
      type: 'AccountSettled',
      data: {
        leftEntity: LEFT,
        rightEntity: RIGHT,
        tokenId: 1,
        leftReserve: '0',
        rightReserve: '0',
        collateral: '0',
        ondelta: '0',
        nonce: 1,
      },
    }], TEST_CLAUSE_EVALUATOR);

    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(1)?.rightHold).toBe(6n);
    expect(account.state.jNonce).toBe(1);
  });
}
