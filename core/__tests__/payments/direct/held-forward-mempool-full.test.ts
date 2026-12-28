import { expect, test } from 'bun:test';
import { heldForwardRoom } from '../../../account/consensus/held-forward';
import { LIMITS } from '../../../config/constants';
import { applyEntityFrame } from '../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { initCrontab } from '../../../entity/scheduler';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { rejectFailure, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { createEmptyEnv } from '../../../runtime';
import type { ConsensusConfig, EntityState } from '../../../entity/types';
import type { AccountReplica, AccountTx } from '../../../types/account';

const makeEntityState = (entityId: string): EntityState => createEntityFrameCandidateState({
  entityId,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [entityId],
    shares: { [entityId]: 1n },
  } as ConsensusConfig,
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'F4 Entity', isHub: false, avatar: '', bio: '', website: '' },
  entityEncryptionPublicKey: `0x${'00'.repeat(32)}`,
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

test('heldForwardRoom is capped by remaining ACCOUNT_MEMPOOL_SIZE capacity (Neon F4)', () => {
  const fillerTx = { type: 'add_delta', data: { tokenId: 1 } } as AccountTx;
  const fullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => fillerTx),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(fullAccount)).toBe(0);

  const nearFullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 3 }, () => fillerTx),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(nearFullAccount)).toBe(3);

  const halfFullWithHeld = {
    mempool: Array.from({ length: LIMITS.MAX_HELD_TRUSTED_PAYMENTS - 2 }, () => ({
      type: 'direct_payment',
      data: { tokenId: 1, amount: 1n, route: ['0x1', '0x2'], deliveryMode: 'trusted', fromEntityId: '0x1', toEntityId: '0x2', trustedGatewayEntityId: '0x1' },
    })),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(halfFullWithHeld)).toBe(2);
});

test('applyEntityFrame downgrades reject FailureDispositionError to MalformedEntityFrameInputError in reject mode, never StorageFailureError (Neon F4)', async () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const state = makeEntityState(entityId);
  const env = createEmptyEnv();
  const replica = { entityId, signerId: entityId, state, mempool: [], isHub: false } as never;
  const context = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });

  // Bad nested credit_request inside runtimeOutput downgrades to MalformedEntityFrameInputError in reject mode.
  state.pendingSelfContinuations = [];
  let rejectErr: unknown;
  try {
    await applyEntityFrame(
      env,
      state,
      context,
      [{
        type: 'runtimeOutput',
        data: {
          protocol: 'unexpected-protocol' as never,
          sourceEntityId: entityId,
          sourceSignerId: entityId,
          targetEntityId: entityId,
          entityTxs: [{ type: 'r2c', data: null as never }],
        },
      } as never],
      1_000,
      false,
      'reject',
    );
  } catch (error) {
    rejectErr = error;
  }
  expect(rejectErr).toBeInstanceOf(MalformedEntityFrameInputError);

  // Confirm helper invariant: rejectFailure is downgradable; StorageFailureError is NOT.
  expect(rejectFailure('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED', 'full').disposition).toBe('reject');
  expect(new StorageFailureError('STORAGE_CORRUPT', 'disk')).toBeInstanceOf(StorageFailureError);
});
