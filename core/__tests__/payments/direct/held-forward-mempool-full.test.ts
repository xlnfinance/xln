import { expect, test } from 'bun:test';
import { heldForwardRoom } from '../../../account/consensus/held-forward';
import { accountMempoolHeadroom } from '../../../account/input/mempool';
import { LIMITS } from '../../../config/constants';
import { applyEntityFrame } from '../../../entity/consensus/frame/application';
import { materializeEntityInfraContext } from '../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { initCrontab } from '../../../entity/scheduler';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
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
  pendingSelfContinuations: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'F4 Entity', isHub: false, avatar: '', bio: '', website: '' },
  entityEncryptionPublicKey: `0x${'00'.repeat(32)}`,
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

test('heldForwardRoom matches accountMempoolHeadroom including pendingFrame.accountTxs (Neon F4 / Astra P1-1)', () => {
  const fillerTx = { type: 'add_delta', data: { tokenId: 1 } } as AccountTx;
  const fullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, () => fillerTx),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(fullAccount)).toBe(0);
  expect(heldForwardRoom(fullAccount)).toBe(accountMempoolHeadroom(fullAccount));

  const nearFullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 3 }, () => fillerTx),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(nearFullAccount)).toBe(3);

  const pendingFullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 5 }, () => fillerTx),
    pendingFrame: { accountTxs: Array.from({ length: 5 }, () => fillerTx) },
  } as unknown as AccountReplica;
  expect(accountMempoolHeadroom(pendingFullAccount)).toBe(0);
  expect(heldForwardRoom(pendingFullAccount)).toBe(0);

  const pendingNearFullAccount = {
    mempool: Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE - 5 }, () => fillerTx),
    pendingFrame: { accountTxs: Array.from({ length: 2 }, () => fillerTx) },
  } as unknown as AccountReplica;
  expect(accountMempoolHeadroom(pendingNearFullAccount)).toBe(3);
  expect(heldForwardRoom(pendingNearFullAccount)).toBe(3);

  const halfFullWithHeld = {
    mempool: Array.from({ length: LIMITS.MAX_HELD_TRUSTED_PAYMENTS - 2 }, () => ({
      type: 'direct_payment',
      data: { tokenId: 1, amount: 1n, route: ['0x1', '0x2'], deliveryMode: 'trusted', fromEntityId: '0x1', toEntityId: '0x2', trustedGatewayEntityId: '0x1' },
    })),
    pendingFrame: undefined,
  } as unknown as AccountReplica;
  expect(heldForwardRoom(halfFullWithHeld)).toBe(2);
});

test('applyEntityFrame downgrades plain tx errors in reject mode, while propagating StorageFailureError, halt_runtime, and retry (Neon F4)', async () => {
  const entityId = `0x${'11'.repeat(32)}`;
  const state = makeEntityState(entityId);
  const env = createEmptyEnv();
  const replica = { entityId, signerId: entityId, state, mempool: [], isHub: false } as never;
  const context = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
  const wrappedTx = {
    type: 'runtimeOutput',
    data: {
      protocol: 'unexpected-protocol' as never,
      sourceEntityId: entityId,
      sourceSignerId: entityId,
      targetEntityId: entityId,
      entityTxs: [{ type: 'r2c', data: null as never }],
    },
  } as never;

  await expect(applyEntityFrame(env, state, context, [wrappedTx], 1_000, false, 'reject'))
    .rejects.toBeInstanceOf(MalformedEntityFrameInputError);

  const fatalCases = [
    new StorageFailureError('STORAGE_CORRUPT', 'disk'),
    new FailureDispositionError('halt_runtime', 'SELF_CORRUPT', 'invariant'),
    new FailureDispositionError('retry', 'TRANSIENT_WAIT', 'retry me'),
  ];
  for (const thrown of fatalCases) {
    const throwingEnv = createEmptyEnv();
    throwingEnv.accountAuthorityEntityStage = {
      beginEntityAccountFrame: async () => { throw thrown; },
    } as never;
    const caught = await applyEntityFrame(throwingEnv, state, context, [wrappedTx], 1_000, false, 'reject')
      .then(() => null, (error: unknown) => error);
    expect(caught).toBe(thrown);
    expect(caught).not.toBeInstanceOf(MalformedEntityFrameInputError);
  }
});
