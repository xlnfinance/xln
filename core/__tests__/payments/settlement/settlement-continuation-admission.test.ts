import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import { validateSettlementContinuationValue } from '../../../entity/account/account-metadata-validation';
import { applyEntityTx } from '../../../entity/tx/apply';
import { handleSettlePropose } from '../../../entity/tx/handlers/payments/settle';
import { createEmptyEnv } from '../../../runtime';
import { addr, entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

const LEFT = entity('11');
const RIGHT = entity('22');

describe('settlement continuation admission', () => {
  test('a remote executor or duplicate continuation rejects only the proposal', async () => {
    const env = createEmptyEnv('continuation-executor');
    const state = makeState(LEFT, addr('31'), makeJurisdiction('settlement-transition', 31337, 'a1', 'b2'), RIGHT);
    const propose = (executorIsLeft: boolean) => ({
      type: 'settle_propose' as const,
      data: {
        counterpartyEntityId: RIGHT,
        ops: [{ type: 'c2r' as const, tokenId: 1, amount: 4n }],
        continuation: { actions: [], broadcast: false },
        executorIsLeft,
      },
    });
    const remote = await applyEntityTx(env, state, propose(false));
    expect(remote.skippedError).toBe('SETTLEMENT_CONTINUATION_REQUIRES_LOCAL_EXECUTOR');
    expect(remote.newState).toBe(state);
    expect(remote.candidateEffects).toEqual([]);
    const local = await handleSettlePropose(createEntityFrameCandidateState(state), propose(true), env, { candidateEffects: [] });
    const saved = local.newState.settlementContinuations?.get(RIGHT);
    expect(saved).toBeDefined();
    const duplicate = await applyEntityTx(env, local.newState, propose(true));
    expect(duplicate.skippedError).toBe('SETTLEMENT_CONTINUATION_ALREADY_PENDING');
    expect(duplicate.newState.settlementContinuations?.get(RIGHT)).toEqual(saved);
    expect(duplicate.candidateEffects).toEqual([]);
  });

  test('Entity proposal commits an exact continuation hash beside the Account transition', async () => {
    const env = createEmptyEnv('settlement-transition-continuation-proposal');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftState = makeState(LEFT, addr('31'), jurisdiction, RIGHT);
    const ops = [{ type: 'c2r' as const, tokenId: 1, amount: 4n }];
    const result = await handleSettlePropose(createEntityFrameCandidateState(leftState), {
      type: 'settle_propose',
      data: {
        counterpartyEntityId: RIGHT,
        ops,
        executorIsLeft: true,
        continuation: {
          actions: [{ type: 'r2r', toEntityId: entity('33'), tokenId: 1, amount: 4n }],
          broadcast: true,
        },
      },
    }, env, { candidateEffects: [] });

    const continuation = result.newState.settlementContinuations?.get(RIGHT);
    expect(continuation).toEqual({
      workspaceHash: createSettlementWorkspaceHash(
        result.newState.accounts.get(RIGHT)!.state,
        {
          revision: 1,
          ops,
          lastModifiedByLeft: true,
          executorIsLeft: true,
        },
      ),
      actions: [{ type: 'r2r', toEntityId: entity('33'), tokenId: 1, amount: 4n }],
      broadcast: true,
    });
  });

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
      [one({ type: 'r2e', receivingEntity: entity('33'), tokenId: 1, amount: 4n }), 'ENTITY_INVALID:0'],
      [one({ ...r2c, receivingEntityId: RIGHT }), 'ENTITY_INVALID:0'],
      [one({ ...r2c, counterpartyId: LEFT }), 'ENTITY_INVALID:0'],
      [one({ ...r2c, receivingEntityId: [LEFT] }), 'ENTITY_INVALID:0'],
    ] as const) {
      const ops = [{ type: 'c2r' as const, tokenId: 1, amount: 4n }];
      const tx = { type: 'settle_propose', data: { counterpartyEntityId: RIGHT, ops, continuation } } as never;
      await expect((async () => handleSettlePropose(createEntityFrameCandidateState(state), tx, env, { candidateEffects: [] }))()).rejects.toMatchObject({
        disposition: 'reject',
        message: `SETTLEMENT_CONTINUATION_${reason}`,
      });
      expect(state.settlementContinuations).toBeUndefined();
      // The storage boundary reads the same rule, so an accepted continuation always restores.
      const stored = { workspaceHash: entity('77'), ...continuation };
      expect(() => validateSettlementContinuationValue(stored, 'TEST', LEFT)).toThrow(`TEST SETTLEMENT_CONTINUATION_${reason}`);
    }
    for (const action of [r2r, r2c, { ...r2c, receivingEntityId: LEFT }]) {
      validateSettlementContinuationValue({ workspaceHash: entity('77'), ...one(action) }, 'TEST');
    }
  });
});
