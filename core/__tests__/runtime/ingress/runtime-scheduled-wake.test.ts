import { describe, expect, test } from 'bun:test';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';

import { HUB_REBALANCE_INTERVAL_MS, initCrontab, scheduleHook } from '../../../entity/scheduler';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { buildSignedEntityCommand } from '../../../entity/command';
import { signedEntityCommandTx } from '../../../entity/command/command-codec';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { deriveEntityEncryptionPublicKey } from '../../../entity/auth/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { applyEntityInput } from '../../../entity/consensus/index';
import { buildReplicaLeaderVoteBody } from '../../../entity/consensus/leader';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import {
  createEmptyEnv,
  hasRuntimeWork,
  processRuntime,
  registerRuntimeFrameCommitCallback,
  waitForRuntimeWorkDrained,
} from '../../../runtime';
import {
  assertScheduledWakeTxAuthorized,
  collectDueScheduledWakeJobs,
  createDueScheduledWakeInputs,
  getNextScheduledWakeTimestamp,
  rebuildScheduledWakeIndex,
  refreshScheduledWakeIndex,
} from '../../../runtime/mempool/scheduled-wake';
import { createRuntimeFrameTransaction, publishRuntimeFrameTransaction } from '../../../runtime/frame/transaction';
import { MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS, type ScheduledWakeTx } from '../../../entity/scheduler/wake/scheduled-wake-validation';
import { safeStringify } from '../../../protocol/serialization';
import { computeCanonicalEntityHash } from '../../../node/storage/canonical-hash';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { RuntimeInput } from '../../../runtime/types';
import { buildCanonicalRuntimeStateSnapshot, restoreDurableRuntimeSnapshot } from '../../../node/storage/wal/snapshot';
import { buildLocalEntityProfile } from '../../../node/network/p2p/gossip/helper';
import { computeProfileHash } from '../../../entity/profile/profile-signing';
import { makeAccount, openWritableEntityAccounts } from '../../helpers/cross-j';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { hubRebalanceTaskAlreadyRanAtTimestamp } from '../../../entity/tx/handlers/account/committed-input';

const entityId = (byte: string): string => `0x${byte.repeat(32)}`;
const signerId = (byte: string): string => `0x${byte.repeat(20)}`;
const commandJurisdiction = {
  name: 'ScheduledWakeCommandTest',
  address: 'browservm://scheduled-wake-command-test',
  chainId: 31_337,
  depositoryAddress: signerId('91'),
  entityRegistryAddress: signerId('92'),
};

const makeState = (id: string, proposer: string, timestamp: number): EntityState => ({
  entityId: id,
  entityEncryptionPublicKey: deriveEntityEncryptionPublicKey(
    `0x${Buffer.from(deriveSignerKeySync(id, 'entity-encryption')).toString('hex')}`,
    id,
  ),
  height: 0,
  timestamp,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [proposer],
    shares: { [proposer]: 1n },
    jurisdiction: commandJurisdiction,
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(id, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'wake-test', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

const accountsWith = (state: EntityState, counterparty: string, account: ReturnType<typeof makeAccount>) => {
  if (!(state.accounts instanceof PersistentEntityAccountMap)) throw new Error('TEST_ACCOUNTS_NOT_COMMITTED_GRAPH');
  return state.accounts.updated(counterparty, account);
};

const makeReplica = (state: EntityState, signer: string, isProposer: boolean): EntityReplica => ({
  entityId: state.entityId,
  signerId: signer,
  entityEncPubKey: '',
  state,
  mempool: [],
  isProposer,
});

const attachLocalEntityKeys = (env: ReturnType<typeof createEmptyEnv>, replica: EntityReplica): EntityReplica => {
  const keys = provisionTestEntityEncryptionKey(env, replica.entityId);
  replica.state.entityEncryptionPublicKey = keys.publicKey;
  return replica;
};

type Env = ReturnType<typeof createEmptyEnv>;

const indexOf = (target: Env) => {
  const index = target.infrastructure?.scheduledWakeIndex;
  if (!index) throw new Error('TEST_SCHEDULED_WAKE_INDEX_MISSING');
  return index;
};

// The deadline the index holds for each replica: all a wake poll can observe.
const deadlines = (target: Env): Record<string, number> => {
  const index = indexOf(target);
  return Object.fromEntries(
    index.heap
      .filter(entry => index.generations.get(`${entry.entityId}:${entry.signerId}`) === entry.generation)
      .map((entry): [string, number] => [`${entry.entityId}:${entry.signerId}`, entry.dueAt]),
  );
};

const fullRebuild = (env: Env): Record<string, number> => {
  const fresh = createEmptyEnv('scheduled-wake-full-rebuild');
  for (const [replicaKey, replica] of env.state.eReplicas) fresh.state.eReplicas.set(replicaKey, replica);
  rebuildScheduledWakeIndex(fresh);
  return deadlines(fresh);
};

describe('runtime scheduled wake', () => {
  test('rejects an Entity frame timestamp regression before applying transactions', async () => {
    const proposer = signerId('30');
    const state = makeState(entityId('20'), proposer, 2_000);
    state.height = 1;
    state.prevFrameHash = `0x${'20'.repeat(32)}`;
    const env = createEmptyEnv('entity-frame-timestamp-regression');
    env.state.timestamp = 2_100;

    await expect(applyEntityFrameWithMaterializedTestInfraContext(env, state, [], 1_999)).rejects.toThrow(
      'ENTITY_FRAME_TIMESTAMP_REGRESSION:previous=2000:proposed=1999',
    );
    expect(state.timestamp).toBe(2_000);
    expect(state.height).toBe(1);
  });

  test('a pending account frame schedules no automatic resend or unrelated hub wake', () => {
    const id = entityId('20');
    const proposer = signerId('30');
    const counterparty = entityId('21');
    const state = makeState(id, proposer, 0);
    state.hubRebalanceConfig = {} as never;
    const account = makeAccount(id, counterparty);
    account.pendingFrame = { ...account.currentFrame, height: 1, timestamp: 0, accountTxs: [] };
    state.accounts = accountsWith(state, counterparty, account);

    expect(collectDueScheduledWakeJobs(state, HUB_REBALANCE_INTERVAL_MS, true)).toEqual([]);
    expect(collectDueScheduledWakeJobs(state, 1_000_000, false)).toEqual([]);
  });

  test('does not rearm a same-timestamp rebalance kick after the task already ran', () => {
    const id = entityId('24');
    const proposer = signerId('34');
    const state = makeState(id, proposer, 10_000);
    const task = state.crontabState?.tasks.get('hubRebalance');
    if (!task) throw new Error('TEST_HUB_REBALANCE_TASK_MISSING');

    task.lastRun = 9_000;
    expect(hubRebalanceTaskAlreadyRanAtTimestamp(state)).toBe(false);

    task.lastRun = state.timestamp;
    expect(hubRebalanceTaskAlreadyRanAtTimestamp(state)).toBe(true);
  });

  test('quiesce preserves newly-due hooks without treating them as drainable work', async () => {
    const env = createEmptyEnv('scheduled-wake-quiesce');
    env.scenarioMode = false;
    const id = entityId('29');
    const proposer = signerId('39');
    const state = makeState(id, proposer, Date.now() - 1_000);
    scheduleHook(state.crontabState!, {
      id: 'due-after-runtime-stopped',
      triggerAt: Date.now() - 1,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));
    env.infrastructure!.persistenceQuiescing = true;

    expect(hasRuntimeWork(env)).toBe(false);
    const before = computeCanonicalEntityHash(env.state.eReplicas.get(`${id}:${proposer}`)!).hash;
    const height = env.state.height;
    // Use the production quiet period; a 20ms scheduler budget is not a quiescence invariant.
    expect(await waitForRuntimeWorkDrained(env)).toBe(true);
    expect(env.state.height).toBe(height);
    expect(computeCanonicalEntityHash(env.state.eReplicas.get(`${id}:${proposer}`)!).hash).toBe(before);
    expect(state.crontabState?.hooks.has('due-after-runtime-stopped')).toBe(true);
  });

  test('does not initialize consensus crontab state outside a committed Entity frame', async () => {
    const env = createEmptyEnv('scheduled-wake-noop-state-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = false;
    const id = entityId('30');
    const proposer = signerId('40');
    const state = makeState(id, proposer, 9_000);
    delete state.crontabState;
    const replica = makeReplica(state, proposer, true);
    const before = computeCanonicalEntityHash(replica).hash;

    const result = await applyEntityInput(env, replica, {
      entityId: id,
      signerId: proposer,
      entityTxs: [],
    });

    expect(computeCanonicalEntityHash(result.workingReplica).hash).toBe(before);
    expect(result.workingReplica.state.crontabState).toBeUndefined();
    expect(result.workingReplica.state.timestamp).toBe(9_000);
  });

  test('places a newly due wake before transactions already waiting in proposer mempool', async () => {
    const seed = 'scheduled wake existing mempool ordering';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const proposer = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(env, proposer, deriveSignerKeySync(seed, '1'));
    const id = generateLazyEntityId([proposer], 1n).toLowerCase();
    const state = makeState(id, proposer, 9_000);
    scheduleHook(state.crontabState!, {
      id: 'existing-mempool:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    const replica = attachLocalEntityKeys(env, makeReplica(state, proposer, true));
    replica.mempool.push(
      signedEntityCommandTx(
        buildSignedEntityCommand(env, state, proposer, [
          {
            type: 'chat',
            data: { from: proposer, message: 'already waiting' },
          },
        ]),
      ),
    );
    const wake: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'existing-mempool:due', dueAt: 9_000 }],
      },
    };

    const result = await applyEntityInput(env, replica, {
      entityId: id,
      signerId: proposer,
      entityTxs: [wake],
    });

    expect(result.outcome.kind).toBe('committed');
    expect(readEntityFrameEventMessages(result.workingReplica.state)).toContain(`${proposer}: already waiting`);
    expect(result.workingReplica.state.crontabState?.hooks.has('existing-mempool:due')).toBe(false);
  });

  test('drives an idle active proposer when committed work remains in Entity mempool', async () => {
    const seed = 'entity mempool proposer wake';
    const env = createEmptyEnv(seed);
    env.state.timestamp = 1;
    env.scenarioMode = true;
    env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
    const proposer = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(env, proposer, deriveSignerKeySync(seed, '1'));
    const id = generateLazyEntityId([proposer], 1n).toLowerCase();
    const replica = attachLocalEntityKeys(env, makeReplica(makeState(id, proposer, 1), proposer, true));
    env.state.eReplicas.set(`${id}:${proposer}`, replica);
    const profileHash = computeProfileHash(buildLocalEntityProfile(env, replica.state, 1));
    replica.hankoWitness = new Map([
      [
        profileHash,
        {
          hanko: '0x01',
          type: 'profile',
          entityHeight: 0,
          createdAt: 1,
        },
      ],
    ]);
    replica.mempool.push(
      signedEntityCommandTx(
        buildSignedEntityCommand(env, replica.state, proposer, [
          {
            type: 'chat',
            data: { from: proposer, message: 'left after prior commit' },
          },
        ]),
      ),
    );
    const committedInputs: Array<{ height: number; entityInputs: RuntimeInput['entityInputs'] }> = [];
    registerRuntimeFrameCommitCallback(env, ({ height, runtimeInput }) => {
      committedInputs.push({ height, entityInputs: structuredClone(runtimeInput.entityInputs) });
    });
    await processRuntime(env);

    expect(env.state.height).toBe(1);
    expect(env.state.eReplicas.get(`${id}:${proposer}`)?.state.height).toBe(1);
    const committedReplica = env.state.eReplicas.get(`${id}:${proposer}`);
    expect(committedReplica && readEntityFrameEventMessages(committedReplica.state)).toContain(
      `${proposer}: left after prior commit`,
    );
    expect(env.state.eReplicas.get(`${id}:${proposer}`)?.mempool).toHaveLength(0);
    expect(committedInputs).toEqual([
      {
        height: 1,
        entityInputs: [
          {
            entityId: id,
            signerId: proposer,
            entityTxs: [],
          },
        ],
      },
    ]);
  });

  test('creates a wake only for the explicit proposer replica', () => {
    const env = createEmptyEnv('scheduled-wake-proposer-test');
    env.state.timestamp = 10_000;
    const id = entityId('31');
    const proposer = signerId('41');
    const validator = signerId('42');
    const proposerState = makeState(id, proposer, env.state.timestamp);
    const validatorState = makeState(id, proposer, env.state.timestamp);
    scheduleHook(proposerState.crontabState!, {
      id: 'watchdog:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    scheduleHook(validatorState.crontabState!, {
      id: 'watchdog:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(proposerState, proposer, true));
    env.state.eReplicas.set(`${id}:${validator}`, makeReplica(validatorState, validator, false));

    const inputs = createDueScheduledWakeInputs(env, env.state.timestamp);

    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ entityId: id, signerId: proposer });
    expect(inputs[0]?.entityTxs[0]?.data.jobs).toEqual([{ kind: 'hook', id: 'watchdog:due', dueAt: 9_000 }]);
  });

  test('a board votes out a silent leader only when the others can commit without it', () => {
    const now = 10_000_000;
    const [leader, follower, third] = [signerId('41'), signerId('42'), signerId('43')];
    const board = (validators: string[], signer: string): EntityReplica => {
      const replica = makeReplica(makeState(entityId('31'), leader, 1), signer, signer === leader);
      replica.state.config.validators = validators;
      replica.state.config.threshold = 2n;
      replica.state.config.shares = Object.fromEntries(validators.map(validator => [validator, 1n]));
      replica.mempool = [{ type: 'chat', data: { from: signer, message: 'waits for the board' } }];
      return replica;
    };
    const votesAgainstLeader = (replica: EntityReplica) => {
      const env = createEmptyEnv('leader-timeout-policy');
      env.state.timestamp = now;
      env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, replica);
      return createDueScheduledWakeInputs(env, now).filter(input => input.leaderTimeoutVote).length;
    };
    expect(votesAgainstLeader(board([leader, follower], follower))).toBe(0);
    expect(votesAgainstLeader(board([leader, follower, third], follower))).toBe(1);

    // A leader never starts this. It follows a seat that gave up on this very view.
    const leading = board([leader, follower, third], leader);
    expect(votesAgainstLeader(leading)).toBe(0);
    const given = { ...buildReplicaLeaderVoteBody(leading), voterId: follower, signature: '0x' };
    leading.leaderVotes = new Map([[follower, { ...given, fromView: 7, toView: 8 }]]);
    expect(votesAgainstLeader(leading)).toBe(0);
    leading.leaderVotes = new Map([[follower, given]]);
    expect(votesAgainstLeader(leading)).toBe(1);

    const waiting = board([leader, follower, third], follower);
    waiting.mempool = [];
    const { state, entityId: self } = waiting;
    state.height = 2;
    state.prevFrameHash = entityId('50');
    const peer = entityId('51');
    const account = makeAccount(self, peer);
    account.pendingFrame = { ...account.currentFrame, height: 1, timestamp: 1, stateHash: entityId('52') };
    account.pendingAccountInput = {
      kind: 'ack_frame', fromEntityId: self, toEntityId: peer,
      domain: account.state.domain, disputeConfig: account.state.disputeConfig,
      proposal: { frame: account.pendingFrame, frameHanko: `0x${'53'.repeat(65)}` },
    };
    state.accounts = accountsWith(state, peer, account);
    state.leaderState = { activeValidatorId: leader, view: 0, changedAtHeight: 2 };
    expect(votesAgainstLeader(waiting)).toBe(1);
    // Committing another frame did not make the peer's ACK depend on a new leader.
    state.leaderState = { activeValidatorId: third, view: 2, changedAtHeight: 1 };
    expect(votesAgainstLeader(waiting)).toBe(0);
    state.leaderState = { activeValidatorId: third, view: 2, changedAtHeight: 2 };
    expect(votesAgainstLeader(waiting)).toBe(0);
    const current = { ...buildReplicaLeaderVoteBody(waiting), voterId: leader, signature: '0x' };
    waiting.leaderVotes = new Map([[leader, { ...current, fromView: 1, toView: 2 }]]);
    expect(votesAgainstLeader(waiting)).toBe(0);
    waiting.leaderVotes = new Map([[leader, current]]);
    expect(votesAgainstLeader(waiting)).toBe(1);
    delete waiting.leaderVotes;

    // An approved settlement waiting on its peer is passive even without a pending Account frame.
    const deferred = board([leader, follower, third], follower);
    deferred.mempool = [];
    deferred.state.height = 2;
    deferred.state.prevFrameHash = entityId('50');
    deferred.state.accounts = accountsWith(deferred.state, peer, makeAccount(self, peer));
    deferred.state.deferredAccountProposals = new Map([[peer, entityId('57')]]);
    expect(votesAgainstLeader(deferred)).toBe(1);
    deferred.state.leaderState = { activeValidatorId: third, view: 2, changedAtHeight: 1 };
    expect(votesAgainstLeader(deferred)).toBe(0);

    // Another Account with queued work still needs the leader, even at the same height.
    const other = entityId('54');
    const queued = makeAccount(self, other);
    queued.mempool.push({
      type: 'direct_payment',
      data: { tokenId: 1, amount: 1n, route: [self], deliveryMode: 'direct', fromEntityId: self, toEntityId: other },
    });
    state.accounts = accountsWith(state, other, queued);
    expect(votesAgainstLeader(waiting)).toBe(1);
    const blocked = { ...queued, pendingFrame: { ...queued.currentFrame, height: 1, timestamp: 1, stateHash: entityId('55') } };
    state.accounts = accountsWith(state, other, blocked);
    expect(votesAgainstLeader(waiting)).toBe(0);

    // Waiting for an ACK cannot hide a leader-only deadline after a view change.
    const hookAt = (triggerAt: number) => scheduleHook(state.crontabState!, {
      id: 'watchdog:due', triggerAt, type: 'watchdog', data: {},
    });
    hookAt(now - 1);
    expect(votesAgainstLeader(waiting)).toBe(0);
    hookAt(1);
    expect(votesAgainstLeader(waiting)).toBe(1);

    const idle = board([leader, follower, third], follower);
    idle.mempool = [];
    expect(votesAgainstLeader(idle)).toBe(0);
    scheduleHook(idle.state.crontabState!, { id: 'watchdog:due', triggerAt: 1, type: 'watchdog', data: {} });
    expect(votesAgainstLeader(idle)).toBe(1);
    idle.lastConsensusProgressAt = now - 1;
    expect(votesAgainstLeader(idle)).toBe(0);

    // A lock deadline is derived from the Account. There is no hook in this replica.
    const expiring = board([leader, follower, third], follower);
    expiring.mempool = [];
    const locked = makeAccount(self, peer);
    const lockId = entityId('56');
    locked.state.deltas = requirePersistentAccountStateMap(locked.state.deltas, 'deltas')
      .updated(1, { ...locked.state.deltas.get(1)!, rightHold: 1n });
    locked.state.locks = requirePersistentAccountStateMap(locked.state.locks, 'locks').updated(lockId, {
      lockId, hashlock: lockId, timelock: 10_000n, revealBeforeHeight: 100,
      amount: 1n, tokenId: 1, senderIsLeft: false, createdHeight: 1, createdTimestamp: 1,
    });
    expiring.state.accounts = accountsWith(expiring.state, peer, locked);
    expect(votesAgainstLeader(expiring)).toBe(1);
  });

  test('rejects a scheduled wake forged through external ingress', () => {
    const tx: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: signerId('51'),
        dueAt: 1,
        jobs: [{ kind: 'hook', id: 'forged', dueAt: 1 }],
      },
    };
    expect(() => assertScheduledWakeTxAuthorized(tx, false)).toThrow(/SCHEDULED_WAKE_EXTERNAL_INGRESS_REJECTED/);
  });

  test('replays the same crontab mutation on proposer and validator state', async () => {
    const env = createEmptyEnv('scheduled-wake-replay-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('61');
    const proposer = signerId('62');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, {
      id: 'watchdog:deterministic',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    const tx: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'watchdog:deterministic', dueAt: 9_000 }],
      },
    };

    const proposerResult = await applyEntityFrameWithMaterializedTestInfraContext(
      env,
      state,
      [tx],
      env.state.timestamp,
    );
    const validatorResult = await applyEntityFrameWithMaterializedTestInfraContext(
      env,
      state,
      [tx],
      env.state.timestamp,
    );

    expect(safeStringify(validatorResult.newState)).toBe(safeStringify(proposerResult.newState));
    expect(proposerResult.newState.crontabState?.hooks.has('watchdog:deterministic')).toBe(false);
  });

  test('applies deterministic self-actions in the scheduled wake frame', async () => {
    const env = createEmptyEnv('scheduled-wake-self-action-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('60');
    const proposer = signerId('61');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, {
      id: 'cross-j-sweep:self',
      triggerAt: 9_000,
      type: 'cross_j_orderbook_sweep',
      data: { orderId: 'forgotten-order' },
    });
    const tx: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'cross-j-sweep:self', dueAt: 9_000 }],
      },
    };

    const result = await applyEntityFrameWithMaterializedTestInfraContext(env, state, [tx], env.state.timestamp);

    expect(result.outputs).toEqual([]);
    expect(result.newState.crontabState?.hooks.has('cross-j-sweep:self')).toBe(false);
  });

  test('accepts newly due jobs while a canonical wake waits for its frame', async () => {
    const env = createEmptyEnv('scheduled-wake-frame-delay-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('63');
    const proposer = signerId('64');
    const state = makeState(id, proposer, 9_200);
    scheduleHook(state.crontabState!, {
      id: 'already:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    scheduleHook(state.crontabState!, {
      id: 'became:due',
      triggerAt: 9_500,
      type: 'watchdog',
      data: {},
    });
    const tx: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'already:due', dueAt: 9_000 }],
      },
    };

    const result = await applyEntityFrameWithMaterializedTestInfraContext(env, state, [tx], env.state.timestamp);

    expect(result.newState.crontabState?.hooks.size).toBe(0);
  });

  test('treats canceled wake jobs as diagnostics while executing current frame state', async () => {
    const env = createEmptyEnv('scheduled-wake-canceled-job-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('65');
    const proposer = signerId('66');
    const state = makeState(id, proposer, env.state.timestamp);
    const staleWake: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'canceled:by-j-event', dueAt: 9_000 }],
      },
    };

    const result = await applyEntityFrameWithMaterializedTestInfraContext(env, state, [staleWake], env.state.timestamp);

    expect(result.newState.crontabState?.hooks.size).toBe(0);
  });

  test('rejects a wake that is not the first and only wake in an entity frame', async () => {
    const env = createEmptyEnv('scheduled-wake-order-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('67');
    const proposer = signerId('68');
    const state = makeState(id, proposer, env.state.timestamp);
    const wake: ScheduledWakeTx = {
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: proposer,
        dueAt: 9_000,
        jobs: [{ kind: 'hook', id: 'order:test', dueAt: 9_000 }],
      },
    };

    await expect(
      applyEntityFrameWithMaterializedTestInfraContext(
        env,
        state,
        [{ type: 'chatMessage', data: { message: 'before wake', timestamp: 9_000 } }, wake],
        env.state.timestamp,
      ),
    ).rejects.toThrow('SCHEDULED_WAKE_FRAME_ORDER_INVALID');
    await expect(
      applyEntityFrameWithMaterializedTestInfraContext(env, state, [wake, wake], env.state.timestamp),
    ).rejects.toThrow('SCHEDULED_WAKE_FRAME_ORDER_INVALID');
  });

  test('an early poll preserves tied deadlines and queued wake deduplication', () => {
    const env = createEmptyEnv('scheduled-wake-tied-deadlines');
    const proposer = signerId('41');
    const dueAt = 9_000;
    const ids = [entityId('22'), entityId('11')];
    for (const id of ids) {
      const state = makeState(id, proposer, 1_000);
      scheduleHook(state.crontabState!, { id: 'due', triggerAt: dueAt, type: 'watchdog', data: {} });
      env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));
    }

    expect(createDueScheduledWakeInputs(env, dueAt - 1)).toEqual([]);
    expect(getNextScheduledWakeTimestamp(env)).toBe(dueAt);
    const due = createDueScheduledWakeInputs(env, dueAt);
    expect(due.map(input => input.entityId)).toEqual([entityId('11'), entityId('22')]);
    env.runtimeMempool.entityInputs.push(...due);
    refreshScheduledWakeIndex(env, new Set(ids));
    expect(createDueScheduledWakeInputs(env, dueAt)).toEqual([]);
  });

  test('indexes imported replicas and invalidates detached replicas without rebuilding the loop', () => {
    const env = createEmptyEnv('scheduled-wake-index-sync-test');
    env.state.timestamp = 10_000;
    refreshScheduledWakeIndex(env, new Set());
    const id = entityId('71');
    const proposer = signerId('72');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, {
      id: 'imported:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));

    refreshScheduledWakeIndex(env, new Set());
    expect(getNextScheduledWakeTimestamp(env)).toBe(9_000);

    env.state.eReplicas.clear();
    refreshScheduledWakeIndex(env, new Set());
    expect(getNextScheduledWakeTimestamp(env)).toBeNull();
  });

  test('does not revive stale heap entries when a replica is removed and re-added', () => {
    const env = createEmptyEnv('scheduled-wake-generation-tombstone-test');
    env.state.timestamp = 10_000;
    const id = entityId('73');
    const proposer = signerId('74');
    const firstState = makeState(id, proposer, env.state.timestamp);
    scheduleHook(firstState.crontabState!, {
      id: 'first:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(firstState, proposer, true));
    refreshScheduledWakeIndex(env, new Set());

    env.state.eReplicas.clear();
    refreshScheduledWakeIndex(env, new Set());

    const replacementState = makeState(id, proposer, env.state.timestamp);
    scheduleHook(replacementState.crontabState!, {
      id: 'replacement:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(replacementState, proposer, true));
    refreshScheduledWakeIndex(env, new Set());

    const inputs = createDueScheduledWakeInputs(env, env.state.timestamp);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.entityTxs[0]?.data.jobs).toEqual([{ kind: 'hook', id: 'replacement:due', dueAt: 9_000 }]);
  });

  test('a published frame derives only the replicas it replaced and still equals a full rebuild', () => {
    const env = createEmptyEnv('scheduled-wake-incremental-index');
    env.state.timestamp = 1_000;
    const proposer = signerId('86');
    const [touched, untouched] = [entityId('84'), entityId('85')];
    const key = (id: string): string => `${id}:${proposer}`;
    const install = (id: string, hookAt?: number): void => {
      const state = makeState(id, proposer, env.state.timestamp);
      if (hookAt !== undefined) {
        scheduleHook(state.crontabState!, { id: 'wake', triggerAt: hookAt, type: 'watchdog', data: {} });
      }
      env.state.eReplicas.set(key(id), makeReplica(state, proposer, true));
    };
    // One frame as the Runtime runs it: apply consumes the detached input, installs the next
    // replica object of the Entity it changed and refreshes that Entity. Publish settles the index.
    const commitFrame = (hookAt?: number): void => {
      const frame = createRuntimeFrameTransaction(env);
      frame.frameMempool.entityInputs = [];
      install(touched, hookAt);
      refreshScheduledWakeIndex(env, new Set([touched]));
      publishRuntimeFrameTransaction(frame);
    };

    install(touched);
    install(untouched, 50_000);
    rebuildScheduledWakeIndex(env);
    const index = indexOf(env);
    const untouchedEntry = index.heap.find(entry => entry.entityId === untouched);
    expect(untouchedEntry).toBeDefined();

    // A generation counts the derivations of one replica since the last full rebuild.
    const expectSettled = (derivations: number, expected: Record<string, number>): void => {
      expect(deadlines(env)).toEqual(expected);
      expect(deadlines(env)).toEqual(fullRebuild(env));
      expect(getNextScheduledWakeTimestamp(env)).toBe(Math.min(...Object.values(expected)));
      expect(index.generations.get(key(touched))).toBe(1 + derivations);
      expect(index.generations.get(key(untouched))).toBe(1);
      expect(index.heap.find(entry => entry.entityId === untouched)).toBe(untouchedEntry);
      expect(index.heap.length).toBeLessThanOrEqual(2 * index.replicas.size);
    };

    commitFrame(40_000);
    expectSettled(1, { [key(touched)]: 40_000, [key(untouched)]: 50_000 });
    // Each earlier deadline leaves the replaced entry behind the live one.
    commitFrame(30_000);
    expectSettled(2, { [key(touched)]: 30_000, [key(untouched)]: 50_000 });
    commitFrame(20_000);
    expectSettled(3, { [key(touched)]: 20_000, [key(untouched)]: 50_000 });
    commitFrame(900);
    expectSettled(4, { [key(touched)]: 900, [key(untouched)]: 50_000 });

    // The due wake is queued and its frame leaves it queued. The deadline is out of the heap
    // until publish, then back without another derivation.
    const wakes = createDueScheduledWakeInputs(env, env.state.timestamp);
    expect(wakes.map(input => input.entityId)).toEqual([touched]);
    expect(deadlines(env)).toEqual({ [key(untouched)]: 50_000 });
    env.runtimeMempool.entityInputs.push(...wakes);
    publishRuntimeFrameTransaction(createRuntimeFrameTransaction(env));
    expectSettled(4, { [key(touched)]: 900, [key(untouched)]: 50_000 });
    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);

    // The frame that applies the wake drains the hook.
    commitFrame();
    expectSettled(5, { [key(untouched)]: 50_000 });
  });

  test('a frame that observes J queues no second wake for a wake it deferred', () => {
    const env = createEmptyEnv('scheduled-wake-deferred-wake-j-observation');
    env.state.timestamp = 1_000;
    const id = entityId('87');
    const proposer = signerId('88');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, { id: 'wake', triggerAt: 900, type: 'watchdog', data: {} });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));
    rebuildScheduledWakeIndex(env);

    // Open: the ping queues the wake, then the frame detaches the queue. A frame cap leaves the
    // wake in the detached input.
    const wakes = createDueScheduledWakeInputs(env, env.state.timestamp);
    expect(wakes.map(input => input.entityId)).toEqual([id]);
    env.runtimeMempool.entityInputs.push(...wakes);
    const frame = createRuntimeFrameTransaction(env);
    expect(frame.frameMempool.entityInputs).toEqual(wakes);
    expect(env.runtimeMempool.entityInputs).toEqual([]);

    // Apply: an observeJRange edits the replica in place, and apply derives that Entity again.
    scheduleHook(state.crontabState!, { id: 'observed', triggerAt: 800, type: 'watchdog', data: {} });
    refreshScheduledWakeIndex(env, new Set([id]));

    // Plan: the ping reads the live queue, which does not hold the deferred wake.
    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);

    publishRuntimeFrameTransaction(frame);
    expect(env.runtimeMempool.entityInputs).toEqual(wakes);
    expect(deadlines(env)).toEqual({ [`${id}:${proposer}`]: 800 });
    expect(deadlines(env)).toEqual(fullRebuild(env));
    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);
  });

  test('bounds advisory jobs while draining every due hook from canonical state', async () => {
    const env = createEmptyEnv('scheduled-wake-bounded-diagnostics-test');
    env.state.timestamp = 10_000;
    env.scenarioMode = true;
    const id = entityId('75');
    const proposer = signerId('76');
    const state = makeState(id, proposer, env.state.timestamp);
    for (let index = 0; index < MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS + 1; index += 1) {
      scheduleHook(state.crontabState!, {
        id: `due:${String(index).padStart(4, '0')}`,
        triggerAt: 9_000,
        type: 'watchdog',
        data: {},
      });
    }
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));

    const [input] = createDueScheduledWakeInputs(env, env.state.timestamp);
    expect(input?.entityTxs[0]?.data.jobs).toHaveLength(MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS);

    const result = await applyEntityFrameWithMaterializedTestInfraContext(
      env,
      state,
      input!.entityTxs,
      env.state.timestamp,
    );
    expect(result.newState.crontabState?.hooks.size).toBe(0);
  });

  // The list has room for a thousand jobs, so what it does not say must never be permission to end a dispute.
  test('the end of a dispute that found no room in the list of the wake is not asked for', async () => {
    const env = createEmptyEnv('scheduled-wake-cut-end-test');
    env.state.timestamp = 100_000;
    env.scenarioMode = true;
    const [id, peer, proposer] = [entityId('75'), entityId('77'), signerId('76')];
    const state = makeState(id, proposer, env.state.timestamp);
    const account = makeAccount(id, peer);
    account.activeDispute = { disputeTimeout: 1, observedOnChain: true } as never;
    openWritableEntityAccounts(state).set(peer, account);
    const hook = { id: `dispute-deadline:${peer}`, triggerAt: 90_000, type: 'dispute_deadline' as const, data: { accountId: peer } };
    scheduleHook(state.crontabState!, hook);
    const jobs = Array.from({ length: MAX_SCHEDULED_WAKE_DIAGNOSTIC_JOBS }, (_, index) =>
      ({ kind: 'hook' as const, id: `due:${String(index).padStart(4, '0')}`, dueAt: 80_000 }));
    const wake: ScheduledWakeTx = { type: 'scheduledWake', data: { version: 1, proposerSignerId: proposer, dueAt: 80_000, jobs } };
    const { newState } = await applyEntityFrameWithMaterializedTestInfraContext(env, state, [wake], env.state.timestamp);
    expect(newState.crontabState?.hooks.get(hook.id)?.triggerAt).toBe(130_000);
    expect(newState.jBatchState?.batch.disputeFinalizations ?? []).toEqual([]);
  });

  test('scheduled wakes remain derivable from durable Entity crontab after restore, while pending wake and chat Runtime input are discarded', () => {
    const env = createEmptyEnv('scheduled-wake-snapshot-filter-test');
    env.state.timestamp = 10_000;
    const id = entityId('77');
    const proposer = signerId('78');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, {
      id: 'snapshot:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    env.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));

    const [wakeInput] = createDueScheduledWakeInputs(env, env.state.timestamp);
    if (!wakeInput) throw new Error('scheduled wake fixture missing');
    env.runtimeMempool = {
      runtimeTxs: [],
      entityInputs: [
        {
          ...wakeInput,
          entityTxs: [...wakeInput.entityTxs, { type: 'chatMessage', data: { message: 'keep', timestamp: 9_000 } }],
        },
      ],
    };

    // The checkpoint carries committed Entity state (including crontab); it
    // never carries the ephemeral Runtime mempool.
    const snapshot = buildCanonicalRuntimeStateSnapshot(env);
    expect(snapshot['runtimeInput']).toBeUndefined();

    const restored = createEmptyEnv('scheduled-wake-snapshot-filter-restored');
    restoreDurableRuntimeSnapshot(restored, snapshot);
    expect(restored.runtimeMempool).toEqual({ runtimeTxs: [], entityInputs: [] });

    // The restored process re-derives the same wake purely from durable
    // crontab state, without any assist from the discarded mempool entry.
    restored.state.eReplicas.set(`${id}:${proposer}`, makeReplica(state, proposer, true));
    expect(createDueScheduledWakeInputs(restored, env.state.timestamp)).toEqual([wakeInput]);
  });

  test('does not enqueue another wake while one is awaiting entity consensus', () => {
    const env = createEmptyEnv('scheduled-wake-multisig-dedup-test');
    env.state.timestamp = 10_000;
    const id = entityId('81');
    const proposer = signerId('82');
    const state = makeState(id, proposer, env.state.timestamp);
    scheduleHook(state.crontabState!, {
      id: 'pending:due',
      triggerAt: 9_000,
      type: 'watchdog',
      data: {},
    });
    const replica = makeReplica(state, proposer, true);
    env.state.eReplicas.set(`${id}:${proposer}`, replica);
    const [input] = createDueScheduledWakeInputs(env, env.state.timestamp);
    expect(input).toBeDefined();
    replica.mempool.push(input!.entityTxs[0]!);
    refreshScheduledWakeIndex(env, new Set([id]));

    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);
  });
});
