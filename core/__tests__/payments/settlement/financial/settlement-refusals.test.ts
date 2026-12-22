import { expect, test } from 'bun:test';

import { createSettlementWorkspaceHash } from '../../../../account/tx/handlers/settlement/transition';
import { commitEntityAccountCandidate } from '../../../../entity/state/candidate-map';
import { applyEntityTx } from '../../../../entity/tx/apply';
import { createEmptyEnv } from '../../../../runtime';
import type { SettlementOp } from '../../../../types/account';
import type { EntityTx } from '../../../../types/entity-tx';
import { addr, entity, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');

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
