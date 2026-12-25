import { expect, test } from 'bun:test';

import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { initCrontab } from '../../../entity/scheduler';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import type { EntityReplica } from '../../../entity/types';
import { createEmptyEnv } from '../../../runtime';
import { getNextWallClockWakeTimestamp } from '../../../runtime/mempool/wake';
import { collectReplicaMempoolWakeInputs } from '../../../runtime/mempool/work';

const entityId = `0x${'61'.repeat(32)}`;
const signerId = `0x${'71'.repeat(20)}`;
const counterpartyId = `0x${'81'.repeat(32)}`;

const makeHeldLeaderReplica = (timestamp: number, retryAt: number): EntityReplica => ({
  entityId,
  signerId,
  isProposer: true,
  mempool: [{
    type: 'direct_payment',
    data: {
      tokenId: 1,
      amount: 10n,
      route: [entityId, counterpartyId],
      deliveryMode: 'direct',
      fromEntityId: entityId,
      toEntityId: counterpartyId,
    },
  } as never],
  paymentHoldWake: {
    retryAt,
    entityHeight: 1,
    mempoolLength: 1,
  },
  state: {
    entityId,
    height: 1,
    timestamp,
    nonces: new Map(),
    proposals: new Map(),
    config: {
      mode: 'proposer-based',
      threshold: 1n,
      validators: [signerId],
      shares: { [signerId]: 1n },
    },
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
    deferredAccountProposals: PersistentEntityCollectionMap.empty(),
    settlementContinuations: PersistentEntityCollectionMap.empty(),
    crossJurisdictionSwaps: PersistentEntityCollectionMap.empty(),
    crossJurisdictionAuthorizations: PersistentEntityCollectionMap.empty(),
    messages: [],
    paybook: {
      entries: PersistentEntityCollectionMap.empty('paybookHashlock'),
      feesEarned: 0n,
    },
    crontabState: initCrontab(),
    processedTransactions: new Map(),
    lastFinalizedJHeight: 0,
  },
});

test('paymentHoldWake suppresses busy-loop wakes until retryAt and invalidates on height or mempool change', () => {
  const env = createEmptyEnv('payment-hold-wake');
  env.scenarioMode = true;
  env.state.timestamp = 1_000;
  const retryAt = 6_000;
  const replica = makeHeldLeaderReplica(1_000, retryAt);
  env.state.eReplicas.set(`${entityId}:${signerId}`, replica);

  // While before deadline, no immediate wake is emitted and the loop sleeps until retryAt.
  expect(collectReplicaMempoolWakeInputs(env).entityInputs).toHaveLength(0);
  expect(getNextWallClockWakeTimestamp(env)).toBe(retryAt);

  // Once the clock reaches retryAt, the leader wakes immediately.
  env.state.timestamp = retryAt;
  expect(collectReplicaMempoolWakeInputs(env).entityInputs).toHaveLength(1);

  // Advancing entityHeight invalidates the hold even before retryAt.
  env.state.timestamp = 1_500;
  replica.state.height = 2;
  expect(getNextWallClockWakeTimestamp(env)).toBeNull();
  expect(collectReplicaMempoolWakeInputs(env).entityInputs).toHaveLength(1);

  // Restoring height and adding a new mempool item also invalidates the hold immediately.
  replica.state.height = 1;
  replica.mempool.push(replica.mempool[0]!);
  expect(getNextWallClockWakeTimestamp(env)).toBeNull();
  expect(collectReplicaMempoolWakeInputs(env).entityInputs).toHaveLength(1);
});
