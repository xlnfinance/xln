import { expect, test } from 'bun:test';

import { createSettlementWorkspaceHash } from '../../../../account/tx/handlers/settlement/transition';
import { validateSettlementContinuationValue } from '../../../../entity/account/account-metadata-validation';
import { commitEntityAccountCandidate } from '../../../../entity/state/candidate-map';
import { applyEntityTx } from '../../../../entity/tx/apply';
import { handleSettlePropose } from '../../../../entity/tx/handlers/payments/settle';
import { createEmptyEnv } from '../../../../runtime';
import type { SettlementOp } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { addr, entity, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');

test('a wrong continuation is refused before it is stored, with one reason per broken field', async () => {
  const env = createEmptyEnv('settlement-continuation-refusals');
  const state = makeState(LEFT, addr('31'), makeJurisdiction('settlement-transition', 31337, 'a1', 'b2'), RIGHT);
  const r2r = { type: 'r2r', toEntityId: entity('33'), tokenId: 1, amount: 4n };
  const r2c = { type: 'r2c', counterpartyId: RIGHT, tokenId: 1, amount: 4n };
  const one = (action: unknown) => ({ actions: [action], broadcast: false });
  for (const [continuation, reason] of [
    [{ actions: [], broadcast: false, extra: 1 }, 'FIELDS_INVALID'],
    [{ actions: {}, broadcast: false }, 'ACTIONS_INVALID'],
    [{ actions: [r2r, r2r], broadcast: false }, 'ACTION_LIMIT_EXCEEDED:2'],
    [{ actions: [], broadcast: 1 }, 'BROADCAST_INVALID'],
    [one({ ...r2r, type: 'e2r' }), 'ACTION_INVALID:0'],
    [one({ ...r2r, type: 'constructor' }), 'ACTION_INVALID:0'],
    [one({ ...r2r, receivingEntityId: RIGHT }), 'ACTION_INVALID:0'],
    [one({ ...r2r, tokenId: 0 }), 'TOKEN_INVALID:0'],
    [one({ ...r2r, tokenId: 65_536 }), 'TOKEN_INVALID:0'],
    [one({ ...r2r, amount: 0n }), 'AMOUNT_INVALID:0'],
    [one({ ...r2r, amount: 1n << 256n }), 'AMOUNT_INVALID:0'],
    [one({ ...r2r, toEntityId: entity('00') }), 'ENTITY_INVALID:0'],
    [one({ ...r2c, receivingEntityId: [LEFT] }), 'ENTITY_INVALID:0'],
  ] as const) {
    const ops = [{ type: 'c2r' as const, tokenId: 1, amount: 4n }];
    const tx = { type: 'settle_propose', data: { counterpartyEntityId: RIGHT, ops, continuation } } as never;
    await expect(handleSettlePropose(state, tx, env)).rejects.toMatchObject({
      disposition: 'reject',
      message: `SETTLEMENT_CONTINUATION_${reason}`,
    });
    expect(state.settlementContinuations).toBeUndefined();
    // The storage boundary reads the same rule, so an accepted continuation always restores.
    const stored = { workspaceHash: entity('77'), ...continuation };
    expect(() => validateSettlementContinuationValue(stored, 'TEST')).toThrow(`TEST SETTLEMENT_CONTINUATION_${reason}`);
  }
  for (const action of [r2r, r2c, { ...r2c, receivingEntityId: LEFT }]) {
    validateSettlementContinuationValue({ workspaceHash: entity('77'), ...one(action) }, 'TEST');
  }
});

test('a corrupt stored workspace stops the Runtime whatever the command says', async () => {
  const env = createEmptyEnv('settlement-workspace-corruption');
  const ops: SettlementOp[] = [{ type: 'c2r', tokenId: 1, amount: 4n }];
  const body = { revision: 1, ops, lastModifiedByLeft: false, executorIsLeft: false, status: 'awaiting_counterparty' as const };
  const workspaceHash = createSettlementWorkspaceHash({ leftEntity: LEFT, rightEntity: RIGHT }, body);
  const wrongHash = `0x${'ab'.repeat(32)}`;
  for (const [corrupt, reason] of [
    [{ workspaceHash: wrongHash }, 'SETTLEMENT_WORKSPACE_HASH_CORRUPTION'],
    [{ workspaceHash, status: 'proposed' as never }, 'SETTLEMENT_WORKSPACE_PHASE_INVALID:proposed'],
  ] as const) {
    const state = makeState(LEFT, addr('31'), makeJurisdiction('settlement-transition', 31337, 'a1', 'b2'), RIGHT);
    const account = openWritableEntityAccounts(state).getForWrite(RIGHT)!;
    account.state.settlementWorkspace = { ...body, createdAt: 1, lastUpdatedAt: 1, ...corrupt };
    state.accounts = commitEntityAccountCandidate(state.accounts);
    for (const tx of [
      { type: 'settle_approve', data: { counterpartyEntityId: RIGHT, workspaceHash } },
      { type: 'settle_approve', data: { counterpartyEntityId: RIGHT, workspaceHash: wrongHash } },
      { type: 'settle_update', data: { counterpartyEntityId: RIGHT, ops } },
      { type: 'settle_reject', data: { counterpartyEntityId: RIGHT } },
      { type: 'settle_execute', data: { counterpartyEntityId: RIGHT } },
    ] satisfies EntityTx[]) {
      await expect(applyEntityTx(env, state, tx)).rejects.toMatchObject({
        disposition: 'halt_runtime',
        message: expect.stringContaining(reason),
      });
    }
  }
});
