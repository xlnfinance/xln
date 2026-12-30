import { expect, test } from 'bun:test';

import vectors from '../../rscore/hub-rebalance-wake-vectors.json';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { createDefaultDelta } from '../../../account/state/delta';
import { LIMITS } from '../../../config/constants';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { generateLazyEntityId } from '../../../entity/factory';
import { executeCrontab, initCrontab } from '../../../entity/scheduler';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import type { AccountTxTarget } from '../../../entity/tx/handlers/account/orderbook/queue';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { batchAddExternalTokenToReserve, batchAddReserveToCollateral, batchAddReserveToReserve, initJBatch } from '../../../jurisdiction/machine/batch';
import { provisionTestEntityEncryptionKey } from '../../../qa/entity-creation-fixture';
import { createEmptyEnv, processRuntime } from '../../../runtime';
import {
  collectDueScheduledWakeJobs, createDueScheduledWakeInputs, getNextScheduledWakeTimestamp, refreshScheduledWakeIndex, settleScheduledWakeIndex,
} from '../../../runtime/mempool/scheduled-wake';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { installJurisdictions, makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';
import { catalogUsdReferenceTokens, createTestJReplica } from '../../helpers/j-replica';

type Case = {
  name: string;
  workAt: number | null;
  token?: number;
  reserve: string;
  spent?: string;
  drafted?: string;
  debt?: string;
  credit?: string;
  collateral?: string;
  row?: boolean;
  queueFull?: boolean;
  settlement?: string;
  request?: {
    requestedAt?: number; fee?: string; left?: string; byHub?: boolean; submitted?: boolean;
    refundQueued?: boolean; refunded?: string;
  };
};
const cases: Case[] = vectors.cases;

const hubId = `0x${'11'.repeat(32)}`;
const peerId = `0x${'ff'.repeat(32)}`; // The hub is on the left whatever its id.
const jurisdiction = {
  ...makeJurisdiction('hub-rebalance-wake', 31_337, 'aa', 'bb'),
  usdReferenceTokens: catalogUsdReferenceTokens,
};

const accountOf = (row: Case, token: number, hub: string): AccountReplica => {
  const account = makeAccount(hub, peerId, jurisdiction);
  const collateral = BigInt(row.collateral ?? 0);
  account.state.deltas = row.row === false ? account.state.deltas.removed(token) : account.state.deltas.updated(token, {
    ...createDefaultDelta(token),
    collateral,
    offdelta: -BigInt(row.debt ?? (row.request ? 400 : 0)),
    leftCreditLimit: BigInt(row.credit ?? 1_000),
  });
  if (row.queueFull) account.mempool = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, index) => ({
    type: 'swap_cancel_request', data: { offerId: `offer-${index}` },
  }));
  if (row.settlement) account.state.settlementWorkspace = {
    workspaceHash: `0x${'ab'.repeat(32)}`, ops: [{ type: 'c2r', tokenId: 1, amount: 1n }], rightHanko: '0x12',
    lastModifiedByLeft: true, executorIsLeft: true, status: 'ready_to_submit', revision: 1, createdAt: 1, lastUpdatedAt: 1,
  } as NonNullable<AccountReplica['state']['settlementWorkspace']>;
  const { request } = row;
  if (!request) return account;
  account.state.requestedRebalance = account.state.requestedRebalance.updated(token, BigInt(request.left ?? 400));
  account.state.requestedRebalanceFeeState = account.state.requestedRebalanceFeeState.updated(token, {
    requestId: 'request', feeTokenId: token, feePaidUpfront: BigInt(request.fee ?? 5), requestedAmount: 400n,
    policyVersion: 1, requestedAt: request.requestedAt ?? 1_000, requestedByLeft: request.byHub ?? false,
    ...(request.refunded ? { refund: { refundedAmount: BigInt(request.refunded), reason: 'timeout' as const, refundedAt: 1 } } : {}),
  });
  if (request.submitted) {
    account.shadow.rebalance.submittedAtByToken = account.shadow.rebalance.submittedAtByToken.updated(token, 5);
  }
  if (request.refundQueued) account.mempool.push({
    type: 'rebalance_refund', data: { requestId: 'request', requestTokenId: token, amount: 5n, reason: 'timeout' },
  });
  return account;
};

const hubWith = (row: Case, signerId = 'hub-signer', hub = hubId): EntityState => {
  const token = row.token ?? 1;
  const state = makeState(hub, signerId, jurisdiction);
  state.timestamp = vectors.timestamp;
  state.hubRebalanceConfig = {
    matchingStrategy: 'amount', policyVersion: 1, routingFeePPM: 1, baseFee: 0n,
    rebalanceLiquidityFeeBps: 1n, rebalanceTimeoutMs: vectors.refundTimeoutMs,
  };
  state.reserves.set(token, BigInt(row.reserve));
  state.jBatchState = initJBatch();
  if (row.spent) batchAddReserveToReserve(state.jBatchState, `0x${'77'.repeat(32)}`, token, BigInt(row.spent));
  if (row.drafted) {
    batchAddExternalTokenToReserve(state.jBatchState, hub, `0x${'22'.repeat(20)}`, BigInt(row.drafted), 0, 0n, token);
    batchAddReserveToCollateral(state.jBatchState, hub, peerId, token, BigInt(row.drafted));
  }
  if (row.settlement === 'intended') state.settlementContinuations = new Map([
    [peerId, { workspaceHash: `0x${'ab'.repeat(32)}`, actions: [], broadcast: true }],
  ]);
  state.accounts = PersistentEntityAccountMap.empty(hub, computeEntityAccountValueHash).updated(peerId, accountOf(row, token, hub));
  state.crontabState = initCrontab();
  for (const task of state.crontabState.tasks.values()) task.lastRun = state.timestamp;
  return state;
};

/** Runs the task once and says whether it queued, sent or signed anything. */
const tick = async (state: EntityState): Promise<boolean> => {
  openWritableEntityAccounts(state);
  const env = createEmptyEnv('hub-rebalance-wake');
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  const replica = { entityId: hubId, signerId: 'hub-signer', mempool: [], isProposer: true, state } as unknown as EntityReplica;
  const accountTxs: AccountTxTarget[] = [];
  const accountChanges = new Set<string>();
  const outputs = await executeCrontab(env, replica, state.crontabState!, {
    manualBroadcastInInput: false, accountChanges, accountTxs,
  });
  return outputs.length + accountTxs.length + accountChanges.size > 0;
};

// Parity: a_hub_wakes_only_for_work_that_a_tick_can_move (hub_rebalance.rs), over the same vectors.
test.each(cases.map(row => [row.name, row] as const))('one hour of a hub with %s signs no frame without work', async (_, row) => {
  const state = hubWith(row);
  const wakes: number[] = [];
  for (let now = vectors.timestamp + 1_000; now <= vectors.timestamp + 3_600_000; now += 1_000) {
    if (collectDueScheduledWakeJobs(state, now, true).length > 0) wakes.push(now);
    if (wakes.length > 1) break;
  }
  if (row.workAt === null) {
    expect(wakes).toEqual([]);
    // The answer is the one of the handler, not a second opinion.
    state.timestamp += 3_600_000;
    expect(await tick(state)).toBe(false);
    return;
  }
  const dueAt = Math.max(row.workAt, vectors.timestamp + 1_000);
  expect(wakes[0]).toBe(dueAt);
  expect(collectDueScheduledWakeJobs(state, dueAt, true)).toEqual([{ kind: 'task', id: 'hubRebalance', dueAt }]);
  state.timestamp = dueAt;
  expect(await tick(state), 'the first wake does the work').toBe(true);
}, 30_000); // 3,600 looks at a hub: 1.5 s alone, and over the usual 5 s beside the other test processes.

// Counterexample: a silent peer with a full queue asks for collateral in 128 tokens while the hub has no reserve.
test('one look at a hub without reserve reads the queue of an Account a fixed number of times', () => {
  const row = cases.find(({ request, reserve, queueFull }) => request && !queueFull && reserve === '0')!;
  const reads = (tokens: number): number => {
    const state = hubWith(row);
    const account = state.accounts.get(peerId)!;
    const first = row.token ?? 1;
    const fee = account.state.requestedRebalanceFeeState.get(first)!;
    let count = 0;
    const entry = { get type() { count += 1; return 'swap_cancel_request'; }, data: { offerId: 'offer' } } as unknown as AccountTx;
    let { deltas, requestedRebalance, requestedRebalanceFeeState } = account.state;
    for (let token = 1; token <= tokens; token += 1) {
      deltas = deltas.updated(token, { ...deltas.get(first)!, tokenId: token });
      requestedRebalance = requestedRebalance.updated(token, 400n);
      requestedRebalanceFeeState = requestedRebalanceFeeState.updated(token, { ...fee, feeTokenId: token });
    }
    const crowded = { ...account, mempool: Array.from({ length: 1_000 }, () => entry), state: { ...account.state, deltas, requestedRebalance, requestedRebalanceFeeState } };
    const accounts = new Proxy(state.accounts, { get: (target, name) => {
      if (name === 'get') return (id: string) => id === peerId ? crowded : undefined;
      const member: unknown = Reflect.get(target, name);
      return typeof member === 'function' ? member.bind(target) : member;
    } });
    collectDueScheduledWakeJobs({ ...state, accounts }, vectors.timestamp + 3_600_000, true);
    return count;
  };
  expect(reads(1)).toBeGreaterThan(0);
  expect(reads(3)).toBe(reads(1));
});

test('the Entity height of a hub stands still until its reserve is back', async () => {
  const seed = 'hub-rebalance-wake-height';
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
  env.state.timestamp = vectors.timestamp;
  const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(seed, '1'));
  const row = cases.find(({ name }) => name === 'no reserve and a request without a fee');
  if (!row) throw new Error('TEST_CASE_MISSING');
  const id = generateLazyEntityId([signerId], 1n).toLowerCase();
  const state = hubWith(row, signerId, id);
  state.profile = { ...state.profile, name: 'hub' };
  state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, id).publicKey;
  installJurisdictions(env, jurisdiction);
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica(env.state.jReplicas.get(jurisdiction.name)!));
  const key = `${id}:${signerId}`;
  env.state.eReplicas.set(key, { entityId: id, signerId, entityEncPubKey: '', state, mempool: [], isProposer: true });
  const head = (): EntityReplica => env.state.eReplicas.get(key)!;

  for (let minute = 1; minute <= 60; minute += 1) {
    env.state.timestamp = vectors.timestamp + minute * 60_000;
    await processRuntime(env, createDueScheduledWakeInputs(env, env.state.timestamp));
  }
  expect(head().state.height).toBe(0);

  const funded = head();
  env.state.eReplicas.set(key, { ...funded, state: { ...funded.state, reserves: new Map([[1, 1_000n]]) } });
  settleScheduledWakeIndex(env); // The publish boundary of the frame that brings the reserve.
  env.state.timestamp += 1_000;
  await processRuntime(env, createDueScheduledWakeInputs(env, env.state.timestamp));
  expect(head().state.height).toBeGreaterThan(0);
  expect(head().state.accounts.get(peerId)?.shadow.rebalance.submittedAtByToken.get(1)).toBe(env.state.timestamp);
});

/** A leading Hub whose question about its Accounts is counted: each one reads the strategy once. */
const countedHub = (row: Case) => {
  const env = createEmptyEnv('hub-rebalance-wake-burst');
  env.state.timestamp = vectors.timestamp;
  let asked = 0;
  /** What apply and publish of one frame do to the index. */
  const frame = (at: number, change: Partial<EntityState> = {}): void => {
    env.state.timestamp = at;
    const state: EntityState = { ...(env.state.eReplicas.get(hubId)?.state ?? hubWith(row)), timestamp: at, ...change };
    state.hubRebalanceConfig = Object.defineProperty({ ...state.hubRebalanceConfig! }, 'matchingStrategy', {
      enumerable: false, get: () => { asked += 1; return 'amount' as const; },
    });
    env.state.eReplicas.set(hubId, { entityId: hubId, signerId: 'hub-signer', entityEncPubKey: '', state, mempool: [], isProposer: true });
    refreshScheduledWakeIndex(env, new Set([hubId]));
    settleScheduledWakeIndex(env);
  };
  return { env, frame, asked: () => asked };
};
const caseNamed = (name: string): Case => {
  const row = cases.find(candidate => candidate.name === name);
  if (!row) throw new Error(`TEST_CASE_MISSING:${name}`);
  return row;
};

test('a burst of frames asks a blocked Hub once per interval, and an idle Hub is asked no more', () => {
  const { env, frame, asked } = countedHub(caseNamed('no reserve and a request without a fee'));
  const start = vectors.timestamp + 1_000;
  for (let at = start; at < start + 3_000; at += 10) {
    expect(createDueScheduledWakeInputs(env, at)).toEqual([]);
    frame(at);
  }
  expect(asked()).toBeGreaterThan(0);
  expect(asked(), '300 frames in 3 seconds').toBeLessThanOrEqual(4);

  // The state of the last frame still gets its own answer, and then nothing polls.
  const last = getNextScheduledWakeTimestamp(env);
  expect(last).toBeLessThanOrEqual(start + 4_000);
  expect(createDueScheduledWakeInputs(env, last!)).toEqual([]);
  expect(asked()).toBeLessThanOrEqual(5);
  expect(getNextScheduledWakeTimestamp(env)).toBeNull();
});

test('a reserve that arrives inside a burst wakes the Hub within one interval', () => {
  const { env, frame } = countedHub(caseNamed('no reserve and a request without a fee'));
  const start = vectors.timestamp + 1_000;
  frame(start);
  frame(start + 10, { reserves: new Map([[1, 1_000n]]) });
  let wokenAt: number | null = null;
  for (let at = start + 20; wokenAt === null && at < start + 5_000; at += 10) {
    // Frames without a poll between them must not push the deadline ahead of themselves.
    frame(at);
    if (at % 50 === 0 && createDueScheduledWakeInputs(env, at).length > 0) wokenAt = at;
  }
  expect(wokenAt).not.toBeNull();
  expect(wokenAt!).toBeLessThanOrEqual(start + 1_100);
});

test('a last answer that no longer holds signs no wake', () => {
  const { env, frame } = countedHub(caseNamed('no reserve and a request without a fee'));
  const start = vectors.timestamp + 1_000;
  frame(start, { reserves: new Map([[1, 1_000n]]) });
  expect(getNextScheduledWakeTimestamp(env)).toBeLessThanOrEqual(start);
  frame(start + 10, { reserves: new Map() });
  expect(createDueScheduledWakeInputs(env, start + 10)).toEqual([]);
  expect(getNextScheduledWakeTimestamp(env)).toBeNull();
});
