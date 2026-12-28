import { expect, test } from 'bun:test';

import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
} from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { initCrontab, scheduleHook } from '../../../entity/scheduler';
import {
  accountNeedsBoardHankoRefreshForActivation,
  BOARD_HANKO_REFRESH_HOOK_ID,
  captureAccountBoardHankoRefreshEvidence,
  markBoardRotationHankoRefreshesPending,
} from '../../../entity/tx/state-effects/board-rotation-hanko-refresh';
import { scheduleChangedAccountBoardHankoRefreshes } from '../../../entity/scheduler/board-hanko-refresh-hook';
import { buildQuorumHanko } from '../../../hanko/signing';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import {
  COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS,
  counterpartyBoardHankoRefreshDeadlineHookId,
  ENTITY_REGISTRY_BOARD_GRACE_PERIOD_MS,
  resolveCounterpartyBoardHankoRefreshDeadlineMs,
} from '../../../entity/tx/j-events-board';
import { safeStringify } from '../../../protocol/serialization';
import { J_BATCH_CONTRACT_LIMITS } from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import {
  hydrateEntityStateFromStorage,
  projectPortableAccountDoc,
  projectEntityCoreDoc,
} from '../../../node/storage/read/projections';
import type { EntityReplica, EntityState, JurisdictionConfig } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import { addr, makeAccount, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../../entity/state/persistent-account-map';
import {
  commitEntityFrameCandidateState,
  createEntityFrameCandidateState,
} from '../../../entity/state-clone';

const putCommittedAccount = (
  state: EntityState,
  counterpartyId: string,
  account: ReturnType<typeof makeAccount>,
): void => {
  if (state.accounts instanceof EntityAccountCandidateMap) {
    state.accounts.set(counterpartyId, account);
    commitEntityFrameCandidateState(state);
    return;
  }
  if (!(state.accounts instanceof PersistentEntityAccountMap)) {
    throw new Error('TEST_PERSISTENT_ACCOUNT_MAP_REQUIRED');
  }
  state.accounts = state.accounts.updated(counterpartyId, account);
};

const digest = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;

const jurisdiction = {
  name: 'board-hanko-refresh-scheduler',
  address: 'http://127.0.0.1:8545',
  chainId: 31_337,
  depositoryAddress: addr('d1'),
  entityRegistryAddress: addr('e1'),
  entityRegistryDeploymentBlock: 1,
  registrationBlock: 1,
} satisfies JurisdictionConfig;

const activation = (entityId: string, logIndex = 2): Extract<JurisdictionEvent, { type: 'BoardActivated' }> => ({
  type: 'BoardActivated',
  blockNumber: 44,
  blockHash: digest(44),
  transactionHash: digest(45 + logIndex),
  logIndex,
  data: {
    entityId,
    previousBoardHash: digest(46),
    newBoardHash: digest(47),
    previousBoardValidUntil: '1700604800',
    boardEpoch: '1',
    encodedBoard: '0x',
  },
});

const installBoardHankoRefreshHook = (
  env: RuntimeReplica,
  state: EntityState,
  event: ReturnType<typeof activation>,
): void => {
  openWritableEntityAccounts(state);
  // Production resolves the epoch from the certified registry; the fixture's
  // log index stands in for that strictly increasing EntityRegistry epoch.
  const pending = markBoardRotationHankoRefreshesPending(env, state, {
    entityId: event.data.entityId.toLowerCase(),
    boardEpoch: event.logIndex,
  });
  if (!state.crontabState) throw new Error('TEST_BOARD_HANKO_REFRESH_CRONTAB_MISSING');
  scheduleHook(state.crontabState, {
    id: BOARD_HANKO_REFRESH_HOOK_ID,
    triggerAt: state.timestamp,
    type: 'board_hanko_refresh',
    data: {
      boardEpoch: pending.activation.boardEpoch,
      afterCounterpartyId: '',
    },
  });
};

const scheduledWakeForHook = (
  state: EntityState,
  proposerSignerId: string,
): Extract<EntityTx, { type: 'scheduledWake' }> => {
  const hook = state.crontabState?.hooks.get(BOARD_HANKO_REFRESH_HOOK_ID);
  if (!hook || hook.type !== 'board_hanko_refresh') throw new Error('TEST_BOARD_HANKO_REFRESH_HOOK_MISSING');
  return {
    type: 'scheduledWake',
    data: {
      version: 1,
      proposerSignerId,
      dueAt: hook.triggerAt,
      jobs: [{ kind: 'hook', id: hook.id, dueAt: hook.triggerAt }],
    },
  };
};

const scheduledWakeForId = (
  state: EntityState,
  proposerSignerId: string,
  hookId: string,
): Extract<EntityTx, { type: 'scheduledWake' }> => {
  const hook = state.crontabState?.hooks.get(hookId);
  if (!hook) throw new Error(`TEST_SCHEDULED_HOOK_MISSING:${hookId}`);
  return {
    type: 'scheduledWake',
    data: {
      version: 1,
      proposerSignerId,
      dueAt: hook.triggerAt,
      jobs: [{ kind: 'hook', id: hook.id, dueAt: hook.triggerAt }],
    },
  };
};

const makeCommittedAccount = (
  sourceEntityId: string,
  counterpartyId: string,
  frameHash: string,
) => {
  const account = makeAccount(sourceEntityId, counterpartyId);
  account.currentHeight = 1;
  account.currentFrame = {
    ...account.currentFrame,
    height: 1,
    timestamp: 1,
    jHeight: 43,
    prevFrameHash: digest(90),
    accountStateRoot: frameHash,
    stateHash: frameHash,
  };
  account.currentFrameHanko = '0x01';
  return account;
};

const makeCertifiedCounterpartyAccount = async (
  env: RuntimeReplica,
  sourceEntityId: string,
  signerId: string,
  weight: bigint,
  frameHash: string,
) => {
  const counterpartyId = generateLazyEntityId([{ name: signerId, weight }], 1n).toLowerCase();
  const account = makeCommittedAccount(sourceEntityId, counterpartyId, frameHash);
  account.counterpartyFrameHanko = await buildQuorumHanko(env, counterpartyId, frameHash, [{
    signerId,
    signature: await signAccountFrame(env, signerId, frameHash),
  }], {
    threshold: 1n,
    validators: [signerId],
    shares: { [signerId]: weight },
  });
  return { counterpartyId, account };
};

test('bad board Hanko refresh account cannot block good output and re-arms only after Account evidence changes', async () => {
  const signerId = deriveSignerAddressSync('board-hanko-refresh-bad-good', '1').toLowerCase();
  const sourceEntityId = digest(100);
  const env = createEmptyEnv('board-hanko-refresh-bad-good');
  registerSignerKey(env, signerId, deriveSignerKeySync('board-hanko-refresh-bad-good', '1'));
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 1_000;
  state.crontabState = initCrontab();
  state.leaderState = { activeValidatorId: signerId, view: 0, changedAtHeight: 0 };
  const badFixture = await makeCertifiedCounterpartyAccount(env, sourceEntityId, signerId, 1n, digest(201));
  const goodFixture = await makeCertifiedCounterpartyAccount(env, sourceEntityId, signerId, 2n, digest(202));
  const { counterpartyId: badId, account: bad } = badFixture;
  const { counterpartyId: goodId, account: good } = goodFixture;
  bad.currentDisputeHash = digest(211);
  bad.currentDisputeProofBodyHash = digest(212);
  bad.currentDisputeProofNonce = 7;
  bad.currentDisputeProofProposerIsLeft = true;
  bad.currentDisputeProofHanko = '0x03';
  putCommittedAccount(state, badId, bad);
  putCommittedAccount(state, goodId, good);
  installBoardHankoRefreshHook(env, state, activation(sourceEntityId));

  const evidenceBeforeFirst = captureAccountBoardHankoRefreshEvidence(state, new Set([badId]));
  const first = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForHook(state, signerId), env, { manualBroadcastInInput: false });
  expect(first.outputs.map(output => output.entityId)).toEqual([goodId]);
  expect(first.accountChanges).toEqual([badId, goodId].sort());
  expect(first.hashesToSign).toEqual([expect.objectContaining({ hash: digest(202), type: 'accountFrame' })]);
  expect(first.newState.accounts.get(goodId)?.boardHankoRefreshMigration).toEqual({
    boardEpoch: 2,
    reason: 'issued',
    issuedFrameHeight: 1,
    issuedFrameHash: digest(202),
  });
  expect(first.newState.accounts.get(badId)?.boardHankoRefreshMigration?.reason)
    .toBe('bilateral-dispute-uncertified');
  expect(first.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);
  scheduleChangedAccountBoardHankoRefreshes(
    first.newState,
    evidenceBeforeFirst,
    new Set([badId]),
  );
  expect(first.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);

  const evidenceBeforeCertification = captureAccountBoardHankoRefreshEvidence(
    first.newState,
    new Set([badId]),
  );
  const updatedBad = first.newState.accounts.get(badId)!;
  updatedBad.counterpartyDisputeHash = updatedBad.currentDisputeHash;
  updatedBad.counterpartyDisputeProofBodyHash = updatedBad.currentDisputeProofBodyHash;
  updatedBad.counterpartyDisputeProofNonce = updatedBad.currentDisputeProofNonce;
  updatedBad.counterpartyDisputeProofProposerIsLeft = updatedBad.currentDisputeProofProposerIsLeft;
  updatedBad.counterpartyDisputeProofHanko = '0x04';
  scheduleChangedAccountBoardHankoRefreshes(
    first.newState,
    evidenceBeforeCertification,
    new Set([badId]),
  );
  expect(first.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(true);
  const second = await handleScheduledWakeEntityTx(first.newState, scheduledWakeForHook(first.newState, signerId), env, { manualBroadcastInInput: false });
  expect(second.outputs.map(output => output.entityId)).toEqual([badId]);
  expect(second.accountChanges).toEqual([badId]);
  expect(second.hashesToSign?.map(entry => entry.hash).sort()).toEqual([digest(201), digest(211)].sort());
  expect(second.newState.accounts.get(badId)?.boardHankoRefreshMigration).toEqual({
    boardEpoch: 2,
    reason: 'issued',
    issuedFrameHeight: 1,
    issuedFrameHash: digest(201),
  });
  expect(second.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);
});

test('Account advance re-arms the same activation and issues the current frame board Hanko refresh', async () => {
  const signerId = deriveSignerAddressSync('board-hanko-refresh-frame-race', '1').toLowerCase();
  const sourceEntityId = digest(250);
  const env = createEmptyEnv('board-hanko-refresh-frame-race');
  registerSignerKey(env, signerId, deriveSignerKeySync('board-hanko-refresh-frame-race', '1'));
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 3_000;
  state.crontabState = initCrontab();
  state.leaderState = { activeValidatorId: signerId, view: 0, changedAtHeight: 0 };
  const fixture = await makeCertifiedCounterpartyAccount(
    env,
    sourceEntityId,
    signerId,
    1n,
    digest(251),
  );
  putCommittedAccount(state, fixture.counterpartyId, fixture.account);
  installBoardHankoRefreshHook(env, state, activation(sourceEntityId, 7));

  const first = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForHook(state, signerId), env, { manualBroadcastInInput: false });
  expect(first.outputs).toHaveLength(1);
  expect(first.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);

  const evidenceBeforeAdvance = captureAccountBoardHankoRefreshEvidence(
    first.newState,
    new Set([fixture.counterpartyId]),
  );
  const advanced = first.newState.accounts.get(fixture.counterpartyId)!;
  advanced.currentHeight = 2;
  advanced.currentFrame = {
    ...advanced.currentFrame,
    height: 2,
    prevFrameHash: digest(251),
    accountStateRoot: digest(252),
    stateHash: digest(252),
  };
  advanced.currentFrameHanko = '0x05';
  advanced.counterpartyFrameHanko = await buildQuorumHanko(
    env,
    fixture.counterpartyId,
    digest(252),
    [{
      signerId,
      signature: await signAccountFrame(env, signerId, digest(252)),
    }],
    {
      threshold: 1n,
      validators: [signerId],
      shares: { [signerId]: 1n },
    },
  );
  scheduleChangedAccountBoardHankoRefreshes(
    first.newState,
    evidenceBeforeAdvance,
    new Set([fixture.counterpartyId]),
  );
  expect(first.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(true);

  const second = await handleScheduledWakeEntityTx(first.newState, scheduledWakeForHook(first.newState, signerId), env, { manualBroadcastInInput: false });
  const accountInput = second.outputs[0]?.entityTxs?.[0];
  expect(accountInput).toMatchObject({
    type: 'accountInput',
    data: {
      kind: 'board_hanko_refresh',
      boardHankoRefresh: { height: 2, frameHash: digest(252) },
    },
  });
  expect(second.newState.accounts.get(fixture.counterpartyId)?.boardHankoRefreshMigration)
    .toMatchObject({ reason: 'issued', issuedFrameHeight: 2, issuedFrameHash: digest(252) });
  expect(second.newState.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)).toBe(false);
});

test('1000 board Hanko refreshes drain in deterministic 32-account frames across restart', async () => {
  const signerId = deriveSignerAddressSync('board-hanko-refresh-1000', '1').toLowerCase();
  const sourceEntityId = digest(300);
  let env = createEmptyEnv('board-hanko-refresh-1000');
  env.runtimeId = signerId;
  registerSignerKey(env, signerId, deriveSignerKeySync('board-hanko-refresh-1000', '1'));
  let state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 10_000;
  state.crontabState = initCrontab();
  state.leaderState = { activeValidatorId: signerId, view: 0, changedAtHeight: 0 };
  for (let index = 0; index < 1_000; index += 1) {
    const fixture = await makeCertifiedCounterpartyAccount(
      env,
      sourceEntityId,
      signerId,
      BigInt(index + 1),
      digest(10_000 + index),
    );
    putCommittedAccount(state, fixture.counterpartyId, fixture.account);
  }
  installBoardHankoRefreshHook(env, state, activation(sourceEntityId, 5));
  const sourceReplica = {
    entityId: sourceEntityId,
    signerId,
    state,
    mempool: [],
    isProposer: true,
  } as EntityReplica;
  env.state.eReplicas.set(`${sourceEntityId}:${signerId}`, sourceReplica);

  const delivered: string[] = [];
  let batches = 0;
  while (state.crontabState?.hooks.has(BOARD_HANKO_REFRESH_HOOK_ID)) {
    const hook = state.crontabState.hooks.get(BOARD_HANKO_REFRESH_HOOK_ID);
    if (!hook || hook.type !== 'board_hanko_refresh') throw new Error('TEST_BOARD_HANKO_REFRESH_1000_HOOK_INVALID');
    const nextIds = [...state.accounts.entries()]
      .filter(([counterpartyId, account]) =>
        counterpartyId > hook.data.afterCounterpartyId &&
        accountNeedsBoardHankoRefreshForActivation(account, { boardEpoch: hook.data.boardEpoch }))
      .map(([counterpartyId]) => counterpartyId)
      .sort()
      .slice(0, 32);
    state.timestamp = hook.triggerAt;
    const result = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForHook(state, signerId), env, { manualBroadcastInInput: false });
    expect(result.outputs.length).toBeGreaterThan(0);
    expect(result.accountChanges).toEqual(nextIds);
    expect(result.outputs.length).toBeLessThanOrEqual(32);
    expect(result.hashesToSign?.length).toBe(result.outputs.length);
    expect(Buffer.byteLength(safeStringify({ outputs: result.outputs, hashesToSign: result.hashesToSign })))
      .toBeLessThan(4 * 1024 * 1024);
    delivered.push(...result.outputs.map(output => output.entityId));
    state = result.newState;
    batches += 1;
    if (batches === 1) {
      const core = decodeBuffer<ReturnType<typeof projectEntityCoreDoc>>(
        encodeBuffer(projectEntityCoreDoc(state)),
      );
      const accounts = new Map([...state.accounts].map(([counterpartyId, account]) => [
        counterpartyId,
        decodeBuffer<ReturnType<typeof projectPortableAccountDoc>>(encodeBuffer(projectPortableAccountDoc(account))),
      ]));
      state = hydrateEntityStateFromStorage({ core, accounts, books: new Map() });
      sourceReplica.state = state;
      env.state.eReplicas.set(`${sourceEntityId}:${signerId}`, sourceReplica);
      expect(state.crontabState?.hooks.get(BOARD_HANKO_REFRESH_HOOK_ID)).toEqual(
        result.newState.crontabState?.hooks.get(BOARD_HANKO_REFRESH_HOOK_ID),
      );
      expect([...state.accounts.values()].filter(account => accountNeedsBoardHankoRefreshForActivation(account, {
        boardEpoch: 5,
      })).length).toBe(968);
    }
  }

  expect(batches).toBe(32);
  expect(delivered).toEqual([...state.accounts.keys()].sort());
  expect([...state.accounts.values()].some(account => accountNeedsBoardHankoRefreshForActivation(account, {
    boardEpoch: 5,
  }))).toBe(false);
});

test('missing counterparty board Hanko refresh starts canonical dispute preparation after 24 hours', async () => {
  const signerId = deriveSignerAddressSync('counterparty-boardHankoRefresh-deadline', '1').toLowerCase();
  const sourceEntityId = digest(30_001);
  const counterpartyId = digest(30_002);
  const env = createEmptyEnv('counterparty-boardHankoRefresh-deadline');
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 50_000;
  state.crontabState = initCrontab();
  putCommittedAccount(
    state,
    counterpartyId,
    makeCommittedAccount(sourceEntityId, counterpartyId, digest(30_003)),
  );
  const hookId = counterpartyBoardHankoRefreshDeadlineHookId(counterpartyId, 3);
  scheduleHook(state.crontabState, {
    id: hookId,
    triggerAt: state.timestamp + COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS,
    type: 'counterparty_board_hanko_refresh_deadline',
    data: { accountId: counterpartyId, boardEpoch: 3 },
  });
  state.timestamp += COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS;

  const result = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForId(state, signerId, hookId), env, { manualBroadcastInInput: false });

  expect(result.outputs).toEqual([]);
  expect(result.approvedEntityTxs).toEqual([
    {
      type: 'prepareDispute',
      data: {
        counterpartyEntityId: counterpartyId,
        description: 'counterparty-board-hanko-refresh-deadline-expired',
      },
    },
    {
      type: 'j_broadcast',
      data: { automatic: true },
    },
  ]);
  expect(result.newState.crontabState?.hooks.has(hookId)).toBe(false);
});

test('fresh counterparty board Hanko refresh satisfies every older activation deadline', async () => {
  const signerId = deriveSignerAddressSync('counterparty-boardHankoRefresh-satisfied', '1').toLowerCase();
  const sourceEntityId = digest(31_001);
  const counterpartyId = digest(31_002);
  const env = createEmptyEnv('counterparty-boardHankoRefresh-satisfied');
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 60_000;
  state.crontabState = initCrontab();
  const account = makeCommittedAccount(sourceEntityId, counterpartyId, digest(31_003));
  account.counterpartyBoardHankoRefresh = {
    boardEpoch: 2,
    frameHeight: 1,
    frameHash: digest(31_003),
  };
  putCommittedAccount(state, counterpartyId, account);
  const hookId = counterpartyBoardHankoRefreshDeadlineHookId(counterpartyId, 1);
  scheduleHook(state.crontabState, {
    id: hookId,
    triggerAt: state.timestamp,
    type: 'counterparty_board_hanko_refresh_deadline',
    data: { accountId: counterpartyId, boardEpoch: 1 },
  });

  const result = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForId(state, signerId, hookId), env, { manualBroadcastInInput: false });

  expect(result.outputs).toEqual([]);
  expect(result.approvedEntityTxs).toBeUndefined();
  expect(result.newState.crontabState?.hooks.has(hookId)).toBe(false);
});

test('board Hanko refresh deadlines beyond the J batch dispute-start cap re-arm, never halt', async () => {
  // Nine counterparties rotate boards and skip the refresh; their deadlines
  // fire in one tick. Every planned prepare starts in this one input, and the
  // ninth start used to halt with J_BATCH_LIMIT_EXCEEDED (again on restart).
  const signerId = deriveSignerAddressSync('counterparty-boardHankoRefresh-cap', '1').toLowerCase();
  const sourceEntityId = digest(32_001);
  const env = createEmptyEnv('counterparty-boardHankoRefresh-cap');
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 70_000;
  state.crontabState = initCrontab();
  const hookIds: string[] = [];
  for (let index = 0; index < J_BATCH_CONTRACT_LIMITS.maxDisputeStarts + 1; index += 1) {
    const counterpartyId = digest(32_100 + index);
    putCommittedAccount(state, counterpartyId, makeCommittedAccount(sourceEntityId, counterpartyId, digest(32_200 + index)));
    const hookId = counterpartyBoardHankoRefreshDeadlineHookId(counterpartyId, index + 1);
    hookIds.push(hookId);
    scheduleHook(state.crontabState, {
      id: hookId,
      triggerAt: state.timestamp,
      type: 'counterparty_board_hanko_refresh_deadline',
      data: { accountId: counterpartyId, boardEpoch: index + 1 },
    });
  }
  const jobs = [...hookIds].sort().map(id => ({ kind: 'hook' as const, id, dueAt: state.timestamp }));

  const result = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), { type: 'scheduledWake', data: { version: 1, proposerSignerId: signerId, dueAt: state.timestamp, jobs } }, env, { manualBroadcastInInput: false });

  const prepared = (result.approvedEntityTxs ?? []).filter(tx => tx.type === 'prepareDispute');
  expect(prepared).toHaveLength(J_BATCH_CONTRACT_LIMITS.maxDisputeStarts);
  const rearmed = hookIds.filter(id => result.newState.crontabState?.hooks.has(id));
  expect(rearmed).toEqual([jobs.at(-1)!.id]);
  // R2B-1: disputeStartsFull backs off the refresh deadline by 1_000 ms (60_000 ms when quarantined).
  expect(result.newState.crontabState?.hooks.get(rearmed[0]!)?.triggerAt).toBe(state.timestamp + 1_000);
});

test('stale height counterparty refresh does not disarm deadline watchdog after frame advances (4A4)', async () => {
  const signerId = deriveSignerAddressSync('counterparty-boardHankoRefresh-stale-height', '1').toLowerCase();
  const sourceEntityId = digest(33_001);
  const counterpartyId = digest(33_002);
  const env = createEmptyEnv('counterparty-boardHankoRefresh-stale-height');
  const state = makeState(sourceEntityId, signerId, jurisdiction);
  state.timestamp = 80_000;
  state.crontabState = initCrontab();
  const account = makeCommittedAccount(sourceEntityId, counterpartyId, digest(33_004));
  account.currentHeight = 2;
  account.currentFrame = {
    ...account.currentFrame,
    height: 2,
    stateHash: digest(33_004),
  };
  account.counterpartyBoardHankoRefresh = {
    boardEpoch: 1,
    frameHeight: 1,
    frameHash: digest(33_003),
  };
  putCommittedAccount(state, counterpartyId, account);
  const hookId = counterpartyBoardHankoRefreshDeadlineHookId(counterpartyId, 1);
  scheduleHook(state.crontabState, {
    id: hookId,
    triggerAt: state.timestamp,
    type: 'counterparty_board_hanko_refresh_deadline',
    data: { accountId: counterpartyId, boardEpoch: 1 },
  });

  const result = await handleScheduledWakeEntityTx(createEntityFrameCandidateState(state), scheduledWakeForId(state, signerId, hookId), env, { manualBroadcastInInput: false });

  const prepared = (result.approvedEntityTxs ?? []).filter(tx => tx.type === 'prepareDispute');
  expect(prepared).toEqual([{
    type: 'prepareDispute',
    data: {
      counterpartyEntityId: counterpartyId,
      description: 'counterparty-board-hanko-refresh-deadline-expired',
    },
  }]);
});

test('S2-4: counterparty refresh deadline is anchored to BoardActivated previousBoardValidUntil, never unbounded local clock', () => {
  const activatedAtMs = 1_700_000_000_000;
  const previousBoardValidUntilSec = String((activatedAtMs + ENTITY_REGISTRY_BOARD_GRACE_PERIOD_MS) / 1_000);

  // Ingesting 12 hours after on-chain activation keeps the original +24h deadline (not +36h).
  const ingestedLate12hMs = activatedAtMs + 12 * 60 * 60 * 1_000;
  expect(
    resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate12hMs, previousBoardValidUntilSec),
  ).toBe(activatedAtMs + COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS);

  // Ingesting 5 days late wakes immediately rather than extending into or past the 7-day grace cutoff.
  const ingestedLate5dMs = activatedAtMs + 5 * 24 * 60 * 60 * 1_000;
  expect(
    resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate5dMs, previousBoardValidUntilSec),
  ).toBe(ingestedLate5dMs);

  // If validUntil itself is already past or unset (0), clamp to local clock or 24h ceiling safely.
  expect(resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate12hMs, '0')).toBe(
    ingestedLate12hMs + COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS,
  );
  const expiredGraceMs = activatedAtMs + ENTITY_REGISTRY_BOARD_GRACE_PERIOD_MS + 10_000;
  expect(
    resolveCounterpartyBoardHankoRefreshDeadlineMs(expiredGraceMs, previousBoardValidUntilSec),
  ).toBe(expiredGraceMs);

  // Malformed or negative validUntil fails loudly instead of silently degrading to local clock.
  expect(() => resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate12hMs, 'not-a-number')).toThrow(
    'COUNTERPARTY_BOARD_VALID_UNTIL_INVALID',
  );
  expect(() => resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate12hMs, '-5')).toThrow(
    'COUNTERPARTY_BOARD_VALID_UNTIL_INVALID',
  );
  expect(() => resolveCounterpartyBoardHankoRefreshDeadlineMs(ingestedLate12hMs, '')).toThrow(
    'COUNTERPARTY_BOARD_VALID_UNTIL_INVALID',
  );
});
