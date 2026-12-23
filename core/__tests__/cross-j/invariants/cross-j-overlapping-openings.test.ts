import { storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { expect, test } from 'bun:test';
import { getBytes } from 'ethers';

import { normalizeAccountCreditPolicyRecord } from '../../../account/credit-policy';
import { accountInputAck } from '../../../account/consensus/flush';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { deliveryAccepted, deliveryDeferred } from '../../../protocol/payments/delivery-result';
import { provisionEntityEncryptionKey } from '../../../entity/auth/crypto';
import { buildCertifiedEntityHeadPlan, applyCertifiedEntityHeadPlan } from '../../../entity/consensus/certified-head-plan';
import { generateLazyEntityId } from '../../../entity/factory';
import { cloneCrossJurisdictionRoute, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { applyRuntimeInput, createEmptyEnv, admitAtomicCrossJAccountInputs, closeInfraDb, closeRuntimeDb,
  loadEnvFromStorageByReplay, persistRestoredEnvToDB } from '../../../runtime';
import { ENV_REPLAY_MODE_KEY, writeRuntimeMetadata } from '../../../runtime/replica/environment';
import { computeCanonicalStateHashFromEnv } from '../../../node/storage/canonical-hash';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { deriveEntityEncryptionPrivateKey } from '../../../runtime/registration/entity-creation/crypto';
import { signRuntimeEntityInputsEnvelope } from '../../../runtime/admit/entity-input-envelope-auth';
import { validateInboundP2PEntityInputsEnvelope, selectMatchedCrossJAccountInputPairs } from '../../../runtime/delivery/topology/entity-routing';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { signEntityHashes } from '../../../hanko/signing';
import { dispatchEntityOutputs } from '../../../runtime/delivery/dispatch';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import { createRuntimeRoutingApi } from '../../../runtime/loop/loop-routing';
import { notifyRuntimeStateChanged } from '../../../runtime/frame/notifications';
import { buildPendingNetworkOutputs, groupAtomicCrossJAdmissionOutputs, pruneSettledOutputs } from '../../../runtime/delivery/pending';
import { CROSS_J_LEG_MARGIN, crossJDeadlines, crossJSourceClaimAt } from '../../../extensions/cross-j/deadlines';
import { createProposeAccountsNowInputs, enqueueSiblingLegResend } from '../../../runtime/mempool/propose-accounts-now';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../runtime/mempool/scheduled-wake';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { RoutedEntityInput, RuntimeReplica, RuntimeEntityInputsEnvelope } from '../../../runtime/types';
import {
  addReplica, getTestAccountForWrite, installJurisdictions, jref, makeJurisdiction, makeState, putTestAccountDelta,
} from '../../helpers/cross-j';

const AMOUNT = 1_000n;
const START = 10_000;
const CLAIM_AT = crossJSourceClaimAt(crossJDeadlines({ createdAt: START }).source);

const sourceJ = makeJurisdiction('Source', 1, '11', '12');
const targetJ = makeJurisdiction('Target', 8453, '21', '22');

const makeEnv = (seed: string) => {
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = START;
  installJurisdictions(env, sourceJ, targetJ);
  for (const replica of env.state.jReplicas.values()) {
    Object.assign(replica, {
      blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 0, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 },
    });
  }
  return env;
};

const makeRuntime = (name: string, workers: number, env = makeEnv(`overlap-${name}`)) => {
  const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : undefined;
  if (authority) {
    env.accountAuthorityExecutionMode = 'cutover';
    env.accountAuthorityEntityStageProvider = authority.provider;
  }
  const identity = (role: string) => {
    const slot = `${name}-${role}`;
    const signer = deriveSignerAddressSync('overlap', slot);
    registerSignerKey(env, signer, deriveSignerKeySync('overlap', slot));
    return { env, signer, id: generateLazyEntityId([signer], 1n).toLowerCase() };
  };
  return { env, authority, source: identity('source'), target: identity('target') };
};

/** The user can pay exactly `credit` on the source Account, where it is LEFT. */
const setup = (
  workers: number, credit = AMOUNT, orderIds = ['first', 'second'],
  { hubSeed, userSeed, cohost, targetLimit }: {
    hubSeed?: string; userSeed?: string; cohost?: { hub: RuntimeReplica; user: RuntimeReplica }; targetLimit?: bigint;
  } = {},
) => {
  const hub = makeRuntime(cohost ? 'other-hub' : 'hub', workers, cohost?.hub ?? (hubSeed ? makeEnv(hubSeed) : undefined));
  const user = makeRuntime(cohost ? 'other-user' : 'user', workers, cohost?.user ?? (userSeed ? makeEnv(userSeed) : undefined));
  if (user.source.id > hub.source.id) throw new Error('OVERLAP_USER_MUST_BE_LEFT');
  // The target hub proposes payment to the target user. Put the hub on
  // LEFT so the user's later repayment cannot win a same-height collision.
  if (targetLimit !== undefined && hub.target.id > user.target.id) {
    const hubTarget = hub.target;
    hub.target = { ...user.target, env: hub.env };
    user.target = { ...hubTarget, env: user.env };
    registerSignerKey(hub.env, hub.target.signer, deriveSignerKeySync('overlap', 'user-target'));
    registerSignerKey(user.env, user.target.signer, deriveSignerKeySync('overlap', 'hub-target'));
  }
  const routes = orderIds.map(orderId => withCanonicalCrossJurisdictionRouteHash({
    orderId,
    sourceSignerId: user.source.signer, sourceHubSignerId: hub.source.signer,
    targetHubSignerId: hub.target.signer, targetSignerId: user.target.signer,
    source: { jurisdiction: jref(sourceJ), entityId: user.source.id, counterpartyEntityId: hub.source.id, tokenId: 1, amount: AMOUNT },
    target: { jurisdiction: jref(targetJ), entityId: hub.target.id, counterpartyEntityId: user.target.id, tokenId: 1, amount: AMOUNT },
    status: 'intent', createdAt: START, updatedAt: START,
  }));
  for (const [self, peer, jurisdiction] of [
    [hub.source, user.source, sourceJ], [hub.target, user.target, targetJ],
    [user.source, hub.source, sourceJ], [user.target, hub.target, targetJ],
  ] as const) {
    const state = makeState(self.id, self.signer, jurisdiction, peer.id);
    Object.assign(state, { height: 0, prevFrameHash: 'genesis' });
    state.profile.isHub = self.env === hub.env;
    const account = getTestAccountForWrite(state, peer.id);
    account.proofHeader.nextProofNonce = 1;
    if (jurisdiction === sourceJ) {
      const userIsLeft = account.state.leftEntity === user.source.id;
      const delta = account.state.deltas.get(1)!;
      putTestAccountDelta(account, { ...delta, [userIsLeft ? 'leftCreditLimit' : 'rightCreditLimit']: credit });
    }
    if (self === user.target && targetLimit !== undefined) {
      state.accountCreditPolicies = {
        [hub.target.id]: normalizeAccountCreditPolicyRecord({
          usdCreditLimitMinor: null, tokenHardLimits: { 1: targetLimit },
        }, START),
      };
    }
    const intents = new Map(routes.map(route => [route.orderId, cloneCrossJurisdictionRoute(route)]));
    if (self === hub.source) for (const route of intents.values()) storeCrossJurisdictionRoute(state, route);
    if (self.env === user.env) state.crossJurisdictionAuthorizations = intents;
    addReplica(self.env, state, self.signer);
    const peerRuntimeId = (self.env === hub.env ? user : hub).env.runtimeId!;
    self.env.infrastructure!.verifiedProfileRoutes ??= new Map();
    self.env.infrastructure!.verifiedProfileRoutes.set(peer.id, {
      runtimeId: peerRuntimeId, runtimeSignerId: peer.signer, runtimeEncPubKey: '', lastUpdated: START,
    });
  }
  for (const [env, seedName] of [[hub.env, hubSeed], [user.env, userSeed]] as const) {
    if (!seedName) continue;
    // The restore path rederives owner keys from retained custody seeds, never from the test process's RAM.
    const infra = env.infrastructure!;
    infra.entityEncryptionPrivateKeys = new Map();
    infra.entityEncryptionSeeds = new Map();
    for (const { entityId, state } of env.state.eReplicas.values()) {
      const seed = `0x${'51'.repeat(64)}`;
      infra.entityEncryptionSeeds.set(entityId, seed);
      state.entityEncryptionPublicKey = provisionEntityEncryptionKey(
        env, entityId, deriveEntityEncryptionPrivateKey(getBytes(seed), entityId),
      );
    }
  }
  for (const { env } of [hub, user]) applyCertifiedEntityHeadPlan(env, buildCertifiedEntityHeadPlan(env));
  return { hub, user };
};

/** Deliver committed outputs the way dispatch does: in order, except what an incomplete half holds back. */
const createWire = (
  hub: RuntimeReplica, user: RuntimeReplica, dropRefusal = false, replayUser?: RuntimeReplica,
) => {
  type Lane = { from: RuntimeReplica; to: RuntimeReplica; queue: RoutedEntityInput[] };
  const lanes: Lane[] = [hub, user].flatMap(from => [hub, user].map(to => ({ from, to, queue: [] })));
  const owns = (env: RuntimeReplica, entityId: string) =>
    [...env.state.eReplicas.values()].some(replica => replica.entityId === entityId);
  const run = async (env: RuntimeReplica, entityInputs: RoutedEntityInput[]): Promise<void> => {
    const live = await applyRuntimeInput(env, { runtimeTxs: [], entityInputs });
    const { entityOutbox } = live;
    if (replayUser && env === user) {
      // Replay only the inputs and decision contexts that would reach the WAL.
      // The discarded source must still be evaluated on each refusal.
      const refused = entityOutbox.some(output => output.entityTxs?.some(
        tx => tx.type === 'accountInput' && tx.data.kind === 'dispute',
      ));
      if (refused) {
        expect(live.appliedRuntimeInput.entityInputs).toHaveLength(2);
        expect(entityOutbox).toHaveLength(1);
        expect(entityOutbox[0]?.atomicCrossJurisdictionPair).toBeUndefined();
      }
      writeRuntimeMetadata(replayUser, ENV_REPLAY_MODE_KEY, true);
      replayUser.infrastructure!.replayEntityContexts = structuredClone(live.entityContexts);
      const replay = await applyRuntimeInput(replayUser, structuredClone(live.appliedRuntimeInput));
      expect([...replay.entityContexts.keys()]).toEqual([...live.entityContexts.keys()]);
      expect(replay.entityOutbox).toEqual(entityOutbox);
      expect(computeCanonicalStateHashFromEnv(replayUser)).toBe(computeCanonicalStateHashFromEnv(env));
    }
    for (const output of entityOutbox) {
      if (dropRefusal && output.entityTxs?.some(tx => tx.type === 'accountInput' && tx.data.kind === 'dispute')) continue;
      const lane = lanes.find(({ from, to }) => from === env && owns(to, output.entityId))!;
      lane.queue.push({
        ...structuredClone(output), from: env.runtimeId!, runtimeId: lane.to.runtimeId!,
        sourceRuntimeFrame: { height: env.state.height, timestamp: env.state.timestamp },
      });
    }
  };
  const deliver = async (lane: Lane): Promise<boolean> => {
    const units = groupAtomicCrossJAdmissionOutputs(buildPendingNetworkOutputs(pruneSettledOutputs(lane.from, lane.queue)));
    const ready = units.filter(unit => unit.complete);
    lane.queue = units.filter(unit => !unit.complete).flatMap(unit => unit.outputs);
    for (const leg of lane.queue) enqueueSiblingLegResend(lane.from, leg);
    const resends = lane.from.runtimeMempool!.entityInputs.splice(0);
    if (resends.length > 0) await run(lane.from, resends);
    for (const { outputs } of ready) {
      // One envelope has one source frame, also when its legs were certified in two.
      const sourceRuntimeFrame = outputs.at(-1)!.sourceRuntimeFrame!;
      const enveloped = outputs.map(output => ({ ...output, sourceRuntimeFrame }));
      await run(lane.to, (await admitAtomicCrossJAccountInputs(lane.to, enveloped, false)).inputs);
    }
    return ready.length + resends.length > 0;
  };
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 20; round += 1) {
      let moved = false;
      for (const lane of lanes) moved = await deliver(lane) || moved;
      if (!moved) return;
    }
    throw new Error('OVERLAP_WIRE_NOT_QUIET');
  };
  return { lanes, run, deliver, settle };
};

const committedPulls = (...sides: { env: RuntimeReplica }[]) => sides.flatMap(({ env }) =>
  [...env.state.eReplicas.values()].map(({ state }) =>
    [...state.accounts.values()].flatMap(account => [...account.state.pulls?.values() ?? []])
      .map(pull => pull.crossJurisdiction!.orderId).sort()));

const uncommitted = (...sides: { env: RuntimeReplica }[]) => sides.flatMap(({ env }) =>
  [...env.state.eReplicas.values()].flatMap(({ state }) =>
    [...state.accounts.values()].flatMap(account =>
      [...account.mempool, ...account.pendingFrame?.accountTxs ?? []].map(tx => tx.type))));

const clear = (orderId: string): EntityTx =>
  ({ type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } });
const extendCredit = (counterpartyEntityId: string, amount = 5n): EntityTx =>
  ({ type: 'extendCredit', data: { counterpartyEntityId, tokenId: 1, amount } });

const restart = async (side: ReturnType<typeof makeRuntime>) => {
  const prior = side.env;
  const expected = computeCanonicalStateHashFromEnv(prior);
  try {
    await persistRestoredEnvToDB(prior);
  } finally {
    await closeRuntimeDb(prior);
    await closeInfraDb(prior);
  }
  const recovered = await loadEnvFromStorageByReplay(prior.runtimeId, prior.runtimeSeed, undefined, { readOnly: true });
  if (!recovered) throw new Error('CROSS_J_RESTORE_MISSING');
  side.env = side.target.env = side.source.env = recovered.env;
  expect(computeCanonicalStateHashFromEnv(side.env)).toBe(expected);
  side.env.scenarioMode = true;
  side.env.infrastructure!.verifiedProfileRoutes = new Map(prior.infrastructure!.verifiedProfileRoutes);
};

test.each([
  'repay', 'within-limit', 'overpay', 'missing-refusal', 'mixed', 'partial', 'recovered', 'recovered-partial', 'worker',
] as const)('RC13 target policy, %s', async mode => {
  const restoreBoth = mode === 'recovered-partial';
  const restartSeed = `credit-restart-${process.pid}-${Date.now()}`;
  const targetLimit = mode === 'within-limit' ? 2n * AMOUNT : AMOUNT;
  const { hub, user } = setup(mode === 'worker' ? 1 : 0, AMOUNT, ['credit'], {
    targetLimit,
    ...(mode === 'recovered' || restoreBoth ? { hubSeed: restartSeed } : {}),
    ...(restoreBoth ? { userSeed: `${restartSeed}-user` } : {}),
  });
  const replayUser = mode === 'partial' ? setup(0, AMOUNT, ['credit'], { targetLimit }).user.env : undefined;
  let { run, settle } = createWire(hub.env, user.env, mode === 'missing-refusal', replayUser);
  const targetAccount = (side: typeof hub.target, peer: typeof hub.target) =>
    side.env.state.eReplicas.get(`${side.id}:${side.signer}`)!.state.accounts.get(peer.id)!;
  const pay = async (from: typeof hub.target, to: typeof hub.target, amount = AMOUNT) => {
    const payment = (value: bigint): EntityTx => ({
      type: 'directPayment',
      data: { tokenId: 1, amount: value, deliveryMode: 'direct', targetEntityId: to.id, route: [from.id, to.id] },
    });
    await run(from.env, [{
      entityId: from.id, signerId: from.signer,
      entityTxs: mode === 'mixed' && from === user.target
        ? [payment(1n), payment(amount - 1n)]
        : [payment(amount)],
    }]);
    await settle();
  };
  try {
    expect(hub.target.id < user.target.id).toBe(true);
    await pay(hub.target, user.target);
    for (const account of [targetAccount(hub.target, user.target), targetAccount(user.target, hub.target)]) {
      expect(account.currentHeight).toBe(1);
      expect(account.state.deltas.get(1)?.offdelta).toBe(-AMOUNT);
    }
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
    await settle();
    if (targetLimit === 2n * AMOUNT) {
      expect(committedPulls(hub, user)).toEqual(Array(4).fill(['credit']));
      return;
    }
    // Both opening legs must remain uncommitted. The refused opening must
    // not hold the next Account height against a payment that reduces risk.
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    const source = targetAccount(hub.source, user.source);
    const pending = targetAccount(hub.target, user.target);
    const recipient = targetAccount(user.target, hub.target);
    expect(source.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['cross_pull_lock']);
    expect(pending.pendingFrame?.accountTxs.map(tx => tx.type)).toEqual(['cross_pull_lock']);
    expect(recipient.currentHeight).toBe(1);
    expect(recipient.currentDisputeProofNonce).toBe(pending.currentDisputeProofNonce! + 1);
    for (const side of [user.source, user.target]) {
      const state = side.env.state.eReplicas.get(`${side.id}:${side.signer}`)!.state;
      expect(state.crossJurisdictionAuthorizations?.has('credit')).toBe(true);
    }
    if (mode !== 'missing-refusal') {
      expect(pending.counterpartyDisputeHash).toBe(recipient.currentDisputeHash);
      expect(pending.counterpartyDisputeProofHanko).toBeTruthy();
    }
    const signedSource = source.pendingFrame!.stateHash;
    const signedTarget = pending.pendingFrame!.stateHash;
    const restartPeers = async () => {
      await restart(hub);
      if (restoreBoth) await restart(user);
      ({ run, settle } = createWire(hub.env, user.env));
    };
    if (mode === 'recovered' || restoreBoth) await restartPeers();
    if (mode === 'partial' || restoreBoth) {
      await pay(user.target, hub.target, AMOUNT / 2n);
      expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
      expect(targetAccount(hub.source, user.source).pendingFrame?.stateHash).toBe(signedSource);
      for (const account of [targetAccount(hub.target, user.target), targetAccount(user.target, hub.target)]) {
        expect(account.currentHeight).toBe(2);
        expect(account.state.deltas.get(1)?.offdelta).toBe(-AMOUNT / 2n);
      }
      const retry = targetAccount(hub.target, user.target);
      expect(retry.pendingFrame?.height).toBe(3);
      expect(retry.counterpartyDisputeProofNonce).toBe(retry.currentDisputeProofNonce! + 1);
      if (restoreBoth) await restartPeers();
      await pay(user.target, hub.target, AMOUNT / 2n);
    } else {
      await pay(user.target, hub.target, mode === 'overpay' ? AMOUNT + 1n : AMOUNT);
    }
    if (mode === 'overpay' || mode === 'missing-refusal' || mode === 'mixed') {
      if (mode === 'mixed') expect(targetAccount(user.target, hub.target).pendingFrame?.accountTxs).toHaveLength(2);
      expect(targetAccount(user.target, hub.target).pendingFrame?.accountTxs[0]?.type).toBe('direct_payment');
      expect(targetAccount(hub.source, user.source).pendingFrame?.stateHash).toBe(signedSource);
      expect(targetAccount(hub.target, user.target).pendingFrame?.stateHash).toBe(signedTarget);
      expect(targetAccount(hub.target, user.target).state.deltas.get(1)?.offdelta).toBe(-AMOUNT);
      expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
      return;
    }
    for (const account of [targetAccount(hub.target, user.target), targetAccount(user.target, hub.target)]) {
      expect(account.state.deltas.get(1)?.offdelta).toBe(0n);
      expect(account.currentHeight).toBeGreaterThanOrEqual(2);
    }
    expect(committedPulls(hub, user)).toEqual(Array(4).fill(['credit']));
    expect(targetAccount(hub.source, user.source).currentFrame.stateHash).toBe(signedSource);
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
    for (const side of restoreBoth ? [hub, user] : mode === 'recovered' ? [hub] : []) {
      await closeRuntimeDb(side.env);
      await closeInfraDb(side.env);
    }
  }
}, 20_000);

// An honest user asks for two swaps its Account can fund only one at a time.
test.each([0, 1])('the second overlapping opening waits and the first still closes, workers=%d', async workers => {
  const { hub, user } = setup(workers);
  try {
    const { run, settle } = createWire(hub.env, user.env);
    const submit = async (entityTxs: EntityTx[]) => {
      await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
      await settle();
    };
    await submit([]);
    expect(committedPulls(hub, user)).toEqual([['first'], ['first'], ['first'], ['first']]);

    await submit([clear('first')]);
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    expect(uncommitted(hub, user)).toEqual([]);

    // The close returned the capacity, so the waiting intent now opens.
    await submit([]);
    expect(committedPulls(hub, user)).toEqual([['second'], ['second'], ['second'], ['second']]);
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});

// Nothing is lost on the way here: both sides stay connected and only their frames cross.
test.each([0, 1])('a close finishes when the user wins the height of one leg, workers=%d', async workers => {
  const { hub, user } = setup(workers);
  try {
    const { run, settle } = createWire(hub.env, user.env);
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
    await settle();
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
    await run(user.env, [{ entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] }]);
    await settle();
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    expect(uncommitted(hub, user)).toEqual([]);
    expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});

test.each([0, 1])('two closes finish when one leg was busy for the first of them, workers=%d', async workers => {
  const { hub, user } = setup(workers, 2n * AMOUNT);
  try {
    const { run, settle } = createWire(hub.env, user.env);
    const atHub = (entityTxs: EntityTx[]) => run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
    for (let round = 0; round < 2; round += 1) { await atHub([]); await settle(); }
    expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first', 'second']));
    await atHub([extendCredit(user.source.id)]);
    await atHub([clear('first')]);
    await atHub([clear('second')]);
    await settle();
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    expect(uncommitted(hub, user)).toEqual([]);
  } finally {
    await hub.authority?.close();
    await user.authority?.close();
  }
});

// The user comes back after the source deadline, or the Hub cancels only then. Without a fill nobody is paid late.
test.each(['a busy leg held the cancel', 'the cancel itself is late'])('an unfilled order closes after its deadline: %s', async late => {
  const { hub, user } = setup(0);
  const { run, settle } = createWire(hub.env, user.env);
  const atHub = (entityTxs: EntityTx[]) => run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
  await atHub([]);
  await settle();
  const cancelsInTime = late === 'a busy leg held the cancel';
  if (cancelsInTime) {
    await atHub([extendCredit(user.source.id)]);
    await atHub([clear('first')]);
  }
  const [pull] = [...hub.env.state.eReplicas.values()].flatMap(({ state }) =>
    [...state.accounts.values()].flatMap(account => [...account.state.pulls?.values() ?? []]))
    .filter(({ crossJurisdiction }) => crossJurisdiction!.leg === 'source');
  for (const { env } of [hub, user]) env.state.timestamp = (pull!.deadline + 1) * 1_000;
  if (!cancelsInTime) await atHub([clear('first')]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
});

const statusOf = (env: RuntimeReplica, orderId: string) => [...env.state.eReplicas.values()].map(({ state }) =>
  state.crossJurisdictionSwaps?.get(orderId)?.status);
const accountStatuses = (env: RuntimeReplica) => [...env.state.eReplicas.values()].flatMap(({ state }) =>
  [...state.accounts.values()].map(({ status }) => status ?? 'active'));
const fillHalf = (orderId: string): EntityTx => ({ type: 'crossJurisdictionFillNotice', data: {
  orderId, fillSeq: 1,
  cumulativeExecutionSourceAmount: AMOUNT * 32_768n / 65_535n, cumulativeExecutionTargetAmount: AMOUNT * 32_768n / 65_535n,
} });

/** Both Runtimes sleep until `at`; then each wakes the Entities whose deadlines came due. */
const wakeAt = async (run: ReturnType<typeof createWire>['run'], envs: RuntimeReplica[], at: number): Promise<void> => {
  for (const env of envs) env.state.timestamp = at;
  for (const env of envs) {
    refreshScheduledWakeIndex(env);
    await run(env, createDueScheduledWakeInputs(env, at) as RoutedEntityInput[]);
  }
};

// Dec 11: each of three Hubs emitted two Account proposals with nine zero-fill closes at D_source.
// Exercise the observed timing offsets independently; the failed inputs were not in the WAL.
const cancelNine = async (delay: number, freshHubSeed?: string) => {
  const orders = Array.from({ length: 9 }, (_, i) => `cancel-${delay}-${i}`);
  const { hub, user } = setup(0, 9n * AMOUNT, orders, freshHubSeed ? { hubSeed: freshHubSeed } : {});
  const { lanes, run, deliver, settle } = createWire(hub.env, user.env);
  for (let round = 0; round < orders.length; round++) {
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
    await settle();
    if (committedPulls(hub)[0]?.length === orders.length) break;
  }
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(orders));
  const source = [...hub.env.state.eReplicas.values()].find(r => r.entityId === hub.source.id);
  const deadline = source?.state.crossJurisdictionSwaps?.values().next().value?.sourcePull?.deadline;
  if (!deadline) throw new Error('CANCEL_SOURCE_DEADLINE_MISSING');
  const at = deadline * 1_000;
  hub.env.state.timestamp = at;
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: orders.map(clear) }]);
  const inside = lanes.find(({ from, to }) => from === hub.env && to === hub.env);
  const outbound = lanes.find(({ from, to }) => from === hub.env && to === user.env);
  if (!inside || !outbound) throw new Error('CANCEL_DELIVERY_LANE_MISSING');
  for (let round = 0; round < 20 && inside.queue.length; round++) await deliver(inside);
  const packets = outbound.queue.flatMap(input => input.entityTxs ?? []).flatMap(tx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame' ? [tx.data] : []);
  expect(packets).toHaveLength(2);
  expect(packets.map(p => p.fromEntityId).sort()).toEqual([hub.source.id, hub.target.id].sort());
  for (const { proposal: { frame: packet } } of packets) {
    expect(packet.timestamp).toBe(at);
    expect(packet.accountTxs.map(tx =>
      tx.type === 'cross_pull_close' && tx.data.proof.fillRatio === 0 && tx.data.proof.closeMode === 'pure_cancel'
        ? tx.data.proof.orderId : null,
    ).sort()).toEqual(orders);
  }
  return { hub, user, orders, lanes, outbound, at, run, deliver, settle };
};

test.each([1_446, 1_607, 1_619])('nine cancelled orders close on both legs after %d ms in transit', async delay => {
  const { hub, user, orders, outbound, at, deliver, settle } = await cancelNine(delay);
  for (const { env } of [hub, user]) env.state.timestamp = at + delay;
  await deliver(outbound);
  expect(committedPulls(user)).toEqual([[], []]);
  expect(committedPulls(hub)).toEqual([orders, orders]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  for (const id of orders) expect(statusOf(hub.env, id)).toEqual(['cancelled', 'cancelled']);
});

const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged });
type Lane = ReturnType<typeof createWire>['lanes'][number];
const dispatch = (lane: Lane, ready: boolean | 'pair-only' = true) => {
  const envelopes: RuntimeEntityInputsEnvelope[] = [];
  lane.from.infrastructure!.directEntityInputsDispatch = (target, envelope) => {
    envelopes.push(signRuntimeEntityInputsEnvelope(lane.from, target, envelope));
    const accepted = ready === 'pair-only' ? !!envelope.atomicCrossJurisdictionPair : ready;
    return accepted ? deliveryAccepted() : deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_DIRECT_RECIPIENT_NOT_READY' });
  };
  const pending = [...lane.from.pendingNetworkOutputs ?? [], ...lane.queue.splice(0)];
  const rows = buildPendingNetworkOutputs(pruneSettledOutputs(lane.from, pending));
  dispatchEntityOutputs(lane.from, rows.map(row => {
    const output = validateDeliverableEntityInput(row);
    return { output, targetRuntimeId: output.runtimeId };
  }), routing.getRuntimeOutputRoutingDeps());
  return envelopes;
};
const dispatchPair = (lane: Lane) => {
  const envelopes = dispatch(lane);
  expect(envelopes.map(e => e.entityInputs.length)).toEqual([2]);
  return envelopes[0]!;
};
const receive = (lane: Lane, envelope: RuntimeEntityInputsEnvelope) =>
  validateInboundP2PEntityInputsEnvelope(lane.to, lane.from.runtimeId!, envelope, routing.getRuntimeEntityRoutingDeps());

test('nine cancelled orders survive WAL restore with late and duplicated ACKs', async () => {
  const { hub, user, orders, lanes, outbound, at, run } =
    await cancelNine(1_619, `cancel-restart-${process.pid}-${Date.now()}`);
  // Crash before delivery retirement. Only the User saw the first proposals.
  const original = structuredClone(outbound.queue.splice(0));
  hub.env.pendingNetworkOutputs = original;
  const before = computeCanonicalStateHashFromEnv(hub.env);
  try {
    await persistRestoredEnvToDB(hub.env);
  } finally {
    await closeRuntimeDb(hub.env);
    await closeInfraDb(hub.env);
  }
  user.env.state.timestamp = at + 1_619;
  await run(user.env, receive(outbound, dispatchPair(outbound)));
  const delayed = dispatchPair(lanes.find(lane => lane.from === user.env && lane.to === hub.env)!);
  expect(committedPulls(user)).toEqual([[], []]);
  expect(committedPulls(hub)).toEqual([orders, orders]);

  const recovered = await loadEnvFromStorageByReplay(hub.env.runtimeId, hub.env.runtimeSeed, undefined, { readOnly: true });
  if (!recovered) throw new Error('EXPIRY_WAL_RESTORE_MISSING');
  const { env } = recovered;
  try {
    expect(computeCanonicalStateHashFromEnv(env)).toBe(before);
    expect(encodeBuffer(env.pendingNetworkOutputs)).toEqual(encodeBuffer(original));
    env.scenarioMode = true;
    env.infrastructure!.verifiedProfileRoutes = new Map(hub.env.infrastructure!.verifiedProfileRoutes);
    env.state.timestamp = user.env.state.timestamp = at + 5 * 24 * 60 * 60 * 1_000;
    const wire = createWire(env, user.env);
    const retry = wire.lanes.find(lane => lane.from === env && lane.to === user.env)!;
    const inbound = wire.lanes.find(lane => lane.from === user.env && lane.to === env)!;
    await wire.run(env, createProposeAccountsNowInputs(env, user.env.runtimeId!));
    const signed = (rows: RoutedEntityInput[]) => rows.map(row => encodeBuffer(row.entityTxs).toString('hex')).sort();
    expect(signed(retry.queue)).toEqual(signed(original));
    await wire.run(user.env, receive(retry, dispatchPair(retry)));
    await wire.run(env, receive(inbound, dispatchPair(inbound)));
    await wire.settle();
    expect(committedPulls({ env }, user)).toEqual([[], [], [], []]);
    const heights = () => [env, user.env].flatMap(side => [...side.state.eReplicas.values()].flatMap(({ state }) =>
      [...state.accounts.values()].map(a => [a.currentHeight, a.currentFrame.stateHash, a.state.deltas.get(1)?.offdelta])));
    const settled = heights();
    expect(settled.map(row => row[2])).toEqual([0n, 0n, 0n, 0n]);
    await wire.run(env, receive(inbound, delayed));
    await wire.settle();
    expect(heights()).toEqual(settled);
    expect(pruneSettledOutputs(env, original)).toEqual([]);
    for (const side of [env, user.env]) {
      expect(side.pendingNetworkOutputs).toEqual([]);
      expect(side.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
    }
    expect(uncommitted({ env }, user)).toEqual([]);
    for (const order of orders) expect(statusOf(env, order)).toEqual(['cancelled', 'cancelled']);
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
  }
});

// A Runtime can host User A and Hub B. Reconnection resends their signed Account bytes in replica order.
test('peer-ready keeps both replayed ACKs together across a second atomic pair', async () => {
  const { hub, user } = setup(0, AMOUNT, ['first']);
  const other = setup(0, AMOUNT, ['other'], { cohost: { hub: user.env, user: hub.env } });
  // Registration order A.source, B.source, B.target, A.target. Never reorder packets in the test.
  const replicas = user.env.state.eReplicas;
  const last = `${user.target.id}:${user.target.signer}`;
  const target = replicas.get(last)!;
  replicas.delete(last);
  replicas.set(last, target);
  const { lanes, run, deliver, settle } = createWire(hub.env, user.env);
  const inbound = lanes.find(l => l.from === user.env && l.to === hub.env)!;
  const outbound = lanes.find(l => l.from === hub.env && l.to === user.env)!;
  const propose = async (owner: typeof hub, entityTxs: EntityTx[]) => {
    await run(owner.env, [{ entityId: owner.source.id, signerId: owner.source.signer, entityTxs }]);
    const local = lanes.find(l => l.from === owner.env && l.to === owner.env)!;
    for (let i = 0; i < 20 && local.queue.length; i++) await deliver(local);
  };
  await propose(hub, []);
  await settle();
  await propose(hub, [clear('first')]);
  await run(user.env, receive(outbound, dispatchPair(outbound)));
  // A deferred, marked pair must not merge with the next frame's retransmission.
  const [deferred] = dispatch(inbound, false);
  const ack = deferred?.atomicCrossJurisdictionPair;
  expect(ack?.phase).toBe('ack');
  expect(user.env.pendingNetworkOutputs).toHaveLength(2);
  const retry = () => createProposeAccountsNowInputs(user.env, hub.env.runtimeId!);
  await run(user.env, retry());
  expect(inbound.queue.map(o => o.atomicCrossJurisdictionPair)).toEqual([undefined, undefined]);
  const delayed = dispatch(inbound);
  expect(delayed.map(e => [e.entityInputs.length, e.atomicCrossJurisdictionPair]))
    .toEqual([[2, ack], [2, ack]]);
  expect(user.env.pendingNetworkOutputs).toEqual([]);
  // Hold both envelopes until the interleaved recovery has committed.
  await propose(other.hub, []);
  const proposal = dispatchPair(inbound).atomicCrossJurisdictionPair;
  expect(proposal?.phase).toBe('proposal');
  // One ACK must travel unmarked and leave the independent proposal free to dispatch.
  await run(user.env, retry().filter(input => input.entityId !== user.target.id));
  expect(dispatch(inbound).map(e => [e.entityInputs.length, e.atomicCrossJurisdictionPair]))
    .toEqual([[1, undefined], [2, proposal]]);
  expect(user.env.pendingNetworkOutputs).toEqual([]);
  await run(user.env, retry());
  const envelopes = dispatch(inbound);
  for (const envelope of envelopes) await run(hub.env, receive(inbound, envelope));
  expect(envelopes.map(e => [e.entityInputs.length, e.atomicCrossJurisdictionPair]))
    .toEqual([[2, ack], [2, proposal]]);
  expect(committedPulls(hub)).toEqual([[], [], ['other'], ['other']]);
  for (const envelope of delayed) await run(hub.env, receive(inbound, envelope));
  await settle();
  expect(hub.env.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
  expect(uncommitted(hub, user)).toEqual([]);
});

// The user chooses when its ACK of an opening arrives. The Hub must survive any moment of it.
test('an opening acknowledged at source claim time stays off the book until explicitly cancelled', async () => {
  const { hub, user } = setup(0);
  const { run, lanes, deliver, settle } = createWire(hub.env, user.env);
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  const inside = lanes.find(({ from, to }) => from === hub.env && to === hub.env)!;
  while (await deliver(inside));
  await deliver(lanes.find(({ from, to }) => from === hub.env && to === user.env)!);
  for (const { env } of [hub, user]) env.state.timestamp = CLAIM_AT;
  await settle();
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first']));
  await wakeAt(run, [hub.env, user.env], CLAIM_AT + 500);
  await settle();
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first']));
  for (const { state } of hub.env.state.eReplicas.values()) {
    expect(state.crossJurisdictionBookAdmissions?.size ?? 0).toBe(0);
  }
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(statusOf(hub.env, 'first')).toEqual(['cancelled', 'cancelled']);
});

// The Hub can publish the reveal before the user signs. After the Source deadline no full day is left to carry it
// to Target, so a signature given then pays the Hub for nothing.
test.each([0, 1])('a pair is signed until the Source deadline and refused %d s after it', async late => {
  const { hub, user } = setup(0);
  const { run, lanes, deliver, settle } = createWire(hub.env, user.env);
  // A refusal signs the committed state again, so both Accounts need one. An Account that never committed a frame
  // holds no money, so no order can open on it.
  const userExtends = (amount: bigint) => run(user.env, [
    { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id, amount)] },
    { entityId: user.target.id, signerId: user.target.signer, entityTxs: [extendCredit(hub.target.id, amount)] },
  ]);
  await userExtends(AMOUNT + 10n);
  const inside = lanes.find(({ from, to }) => from === hub.env && to === hub.env)!;
  const outbound = lanes.find(({ from, to }) => from === hub.env && to === user.env)!;
  const opens = () => outbound.queue.some(input => input.entityTxs?.some(tx =>
    tx.type === 'accountInput' && tx.data.kind === 'ack_frame'
      && tx.data.proposal.frame.accountTxs.some(accountTx => accountTx.type === 'cross_pull_lock')));
  for (let round = 0; round < 20 && !opens(); round += 1) {
    for (const lane of lanes) if (!opens()) await deliver(lane);
    if (!opens()) await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  }
  while (await deliver(inside));
  expect(opens()).toBe(true);
  const order = [...hub.env.state.eReplicas.values()]
    .find(({ entityId }) => entityId === hub.source.id)!.state.crossJurisdictionSwaps!.get('first')!;
  for (const { env } of [hub, user]) env.state.timestamp = (order.sourcePull!.deadline + late) * 1_000;
  await deliver(outbound);
  expect(committedPulls(user)).toEqual(late ? [[], []] : [['first'], ['first']]);
  if (!late) return;

  // Neither half stays behind, and both Accounts still move.
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  await userExtends(AMOUNT + 20n);
  await settle();
  expect(uncommitted(hub, user)).toEqual([]);
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
});

test('cancelling a partly filled order before the claim pays the fill on both legs', async () => {
  const { hub, user } = setup(0);
  const { run, settle } = createWire(hub.env, user.env);
  const atHub = (entityTxs: EntityTx[]) => run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
  await atHub([]);
  await settle();
  await atHub([fillHalf('first')]);
  await settle();
  for (const { env } of [hub, user]) env.state.timestamp = CLAIM_AT - 5_000;
  await atHub([clear('first')]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(statusOf(hub.env, 'first')).toEqual(['settled', 'settled']);
});

// The Hub paid the other side of the fill. Only a dispute with the reveal on the source chain pays it back.
test.each(['in time', 'after the Hub slept past the deadline'])('a silent user is taken to the chain: %s', async when => {
  const { hub, user } = setup(0);
  const { run, settle } = createWire(hub.env, user.env);
  const atHub = (entityTxs: EntityTx[]) => run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
  await atHub([]);
  await settle();
  await atHub([fillHalf('first')]);
  const [pull] = [...hub.env.state.eReplicas.values()].flatMap(({ state }) =>
    [...state.accounts.values()].flatMap(account => [...account.state.pulls?.values() ?? []]))
    .filter(({ crossJurisdiction }) => crossJurisdiction!.leg === 'source');
  const disputeAt = (pull!.deadline - CROSS_J_LEG_MARGIN) * 1_000;
  await wakeAt(run, [hub.env], disputeAt - 1_000);
  expect(accountStatuses(hub.env)).toEqual(['active', 'active']);
  await wakeAt(run, [hub.env], when === 'in time' ? disputeAt : (pull!.deadline + 1) * 1_000);
  const { jBatchState } = [...hub.env.state.eReplicas.values()].find(({ entityId }) => entityId === hub.source.id)!.state;
  // The reveal has a deadline and the peer can make the start revert, so it leaves first and alone.
  const { sentBatch, batch } = jBatchState!;
  expect([sentBatch!.batch.hashLadderRegistrations.length, sentBatch!.batch.disputeStarts.length, batch.disputeStarts.length])
    .toEqual(when === 'in time' ? [1, 0, 1] : [0, 1, 0]);
});

const sequence = (seed: number) => (limit: number): number => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor(seed / 65_536) % limit;
};

// Both users and both Hubs change their Accounts while two orders open and close and messages arrive in any order.
// Each of these seeds stalled a pair for ever under an earlier rule.
test.each([234, 364, 446, 873, 876, 1501, 1552, 2006])('no order of events leaves half an order behind, seed=%d', async seed => {
  const { hub, user } = setup(0, 2n * AMOUNT);
  const { lanes, run, deliver, settle } = createWire(hub.env, user.env);
  const next = sequence(seed + 1);
  const atHub = (entityTxs: EntityTx[]) => run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs }]);
  const credits = [[hub.source, user.source], [hub.target, user.target], [user.source, hub.source], [user.target, hub.target]] as const;
  const open = new Set(['first', 'second']);
  for (let step = 0; step < 60; step += 1) {
    const action = next(4);
    const [self, peer] = credits[next(4)]!;
    const orderId = next(2) === 0 ? 'first' : 'second';
    if (action === 0) await atHub([]);
    else if (action === 1) await run(self.env, [{ entityId: self.id, signerId: self.signer, entityTxs: [extendCredit(peer.id, 2n * AMOUNT + BigInt(step))] }]);
    else if (action === 2 && open.has(orderId) && committedPulls(hub)[0]!.includes(orderId)) {
      open.delete(orderId);
      await atHub([clear(orderId)]);
    } else await deliver(lanes[next(lanes.length)]!);
  }
  await settle();
  for (let round = 0; round < 2; round += 1) { await atHub([]); await settle(); }
  expect(committedPulls(hub, user)).toEqual(Array(4).fill([...open].sort()));
  expect(uncommitted(hub, user)).toEqual([]);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(0);
});

const ackCarriers = (inputs: readonly { entityTxs?: EntityTx[] }[]) => inputs.flatMap(input => input.entityTxs ?? [])
  .filter(tx => tx.type === 'accountInput' && accountInputAck(tx.data)).length;
const incidentCount = (...sides: { env: RuntimeReplica }[]) =>
  sides.map(({ env }) => env.infrastructure?.securityIncidents?.size ?? 0);

/** One order is open and the Hub's close pair for it waits in the returned lane. */
const closeInFlight = async (
  beforeClose: (wire: ReturnType<typeof createWire>, sides: ReturnType<typeof setup>) => Promise<RoutedEntityInput[]>,
  userSeed?: string,
) => {
  const sides = setup(0, AMOUNT, ['first'], userSeed ? { userSeed } : {});
  const { hub, user } = sides;
  const wire = createWire(hub.env, user.env);
  const lane = (from: RuntimeReplica, to: RuntimeReplica) => wire.lanes.find(l => l.from === from && l.to === to)!;
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  await wire.settle();
  await wire.run(hub.env, [
    ...await beforeClose(wire, sides),
    { entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] },
  ]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  return { ...sides, ...wire, outbound: lane(hub.env, user.env), inbound: lane(user.env, hub.env) };
};

// The user's own Account work shares a Runtime frame with the Hub's close pair. Its successor proposal
// would repeat one leg's ACK: three carriers of two legs in one source frame, which no Hub admits.
test.each(['immediate', 'reconnect', 'restart', 'partial'])('a user Account command behind a close pair leaves one ACK per leg, %s', async mode => {
  const seed = mode === 'restart' || mode === 'partial' ? `close-restart-${process.pid}-${Date.now()}` : undefined;
  const wire = await closeInFlight(async () => [], seed);
  const { hub, user, outbound } = wire;
  await wire.run(user.env, [
    ...receive(outbound, dispatchPair(outbound)),
    { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] },
  ]);
  try {
    if (mode !== 'immediate') {
      expect(dispatch(wire.inbound, false).map(e => e.atomicCrossJurisdictionPair?.phase)).toEqual(['ack']);
      expect(user.env.pendingNetworkOutputs).toHaveLength(3);
    }
    if (mode === 'partial') {
      await wire.run(user.env, createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
      const [pair, deferred] = dispatch(wire.inbound, 'pair-only');
      expect(pair!.atomicCrossJurisdictionPair?.phase).toBe('ack');
      expect(deferred!.atomicCrossJurisdictionPair).toBeUndefined();
      expect(user.env.pendingNetworkOutputs!.length).toBeGreaterThan(0);
      await wire.run(hub.env, receive(wire.inbound, pair!));
    }
    if (seed) {
      const pending = encodeBuffer(user.env.pendingNetworkOutputs);
      await restart(user);
      expect(encodeBuffer(user.env.pendingNetworkOutputs)).toEqual(pending);
    }
    const { run, lanes, settle } = seed ? createWire(hub.env, user.env) : wire;
    const inbound = lanes.find(lane => lane.from === user.env && lane.to === hub.env)!;
    if (mode !== 'immediate') {
      await run(user.env, createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
      expect(ackCarriers(inbound.queue)).toBe(2);
    }
    const envelopes = dispatch(inbound);
    expect(user.env.pendingNetworkOutputs).toEqual([]);
    // The Hub takes the delayed pair and the successor together, before any further reconnect.
    await run(hub.env, envelopes.flatMap(envelope => receive(inbound, envelope)));
    await settle();
    expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
    expect(uncommitted(hub, user)).toEqual([]);
    expect(incidentCount(hub, user)).toEqual([0, 0]);
    for (const [self, peer] of [[user.source, hub.source], [hub.source, user.source]] as const) {
      const account = self.env.state.eReplicas.get(`${self.id}:${self.signer}`)!.state.accounts.get(peer.id)!;
      expect(account.state.deltas.get(1)?.rightCreditLimit).toBe(5n);
    }
    if (mode !== 'partial') {
      expect(envelopes.map(e => [e.atomicCrossJurisdictionPair?.phase, e.entityInputs.length, ackCarriers(e.entityInputs)]))
        .toEqual([['ack', 2, 2], [undefined, 1, 0]]);
    }
    const heads = () => [hub.env, user.env].flatMap(env => [...env.state.eReplicas.values()].flatMap(({ state }) =>
      [...state.accounts.values()].map(a => [a.currentHeight, a.currentFrame.stateHash])));
    const settled = heads();
    for (let i = 0; i < 2; i++) {
      await run(user.env, createProposeAccountsNowInputs(user.env, hub.env.runtimeId!));
      await run(hub.env, createProposeAccountsNowInputs(hub.env, user.env.runtimeId!));
      await settle();
      expect(heads()).toEqual(settled);
      expect(uncommitted(hub, user)).toEqual([]);
      expect(incidentCount(hub, user)).toEqual([0, 0]);
    }
  } finally {
    if (seed) {
      await closeRuntimeDb(user.env);
      await closeInfraDb(user.env);
    }
  }
}, 20_000);

// A Hub signs its close pair once and sends it twice in one batch, the second time without the optional
// bundled ACK. Both copies are valid Account input, so the user answers one pair and keeps running.
test('a close pair repeated without its bundled ACK is answered once', async () => {
  const { hub, user, run, settle, outbound, inbound } = await closeInFlight(async ({ run, lanes }, { hub, user }) => {
    // The Hub ACKs a user frame first, so its close proposal bundles that ACK.
    await run(user.env, [{ entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] }]);
    const fromUser = lanes.find(l => l.from === user.env && l.to === hub.env)!;
    return dispatch(fromUser).flatMap(envelope => receive(fromUser, envelope));
  });
  const envelopes = dispatch(outbound);
  const pair = envelopes.find(e => e.atomicCrossJurisdictionPair?.phase === 'proposal')!;
  const signed = receive(outbound, pair);
  expect(ackCarriers(signed)).toBe(1);
  const repeated = signed.map(input => {
    const copy = structuredClone(input);
    copy.sourceRuntimeFrame = { ...input.sourceRuntimeFrame!, height: input.sourceRuntimeFrame!.height + 1 };
    for (const tx of copy.entityTxs ?? []) if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') delete tx.data.ack;
    return copy;
  });
  await run(user.env, [
    ...envelopes.filter(e => e !== pair).flatMap(e => receive(outbound, e)), ...signed, ...repeated,
  ]);
  expect(inbound.queue.map(output => [output.atomicCrossJurisdictionPair?.phase, ackCarriers([output])]))
    .toEqual([['ack', 1], ['ack', 1]]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
});

const captureOpeningPair = async () => {
  const sides = setup(0, AMOUNT, ['first']);
  const { hub, user } = sides;
  const wire = createWire(hub.env, user.env);
  const lane = (from: RuntimeReplica, to: RuntimeReplica) => wire.lanes.find(l => l.from === from && l.to === to)!;
  await wire.run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [] }]);
  while (await wire.deliver(lane(hub.env, hub.env)));
  const outbound = lane(hub.env, user.env);
  const envelopes = dispatch(outbound);
  const pair = envelopes.find(e => e.atomicCrossJurisdictionPair?.phase === 'proposal')!;
  const openingInputs = receive(outbound, pair);
  await wire.run(user.env, [...envelopes.filter(e => e !== pair).flatMap(e => receive(outbound, e)), ...openingInputs]);
  await wire.settle();
  return { ...sides, ...wire, outbound, inbound: lane(user.env, hub.env), openingInputs };
};

const replayWithNextSourceFrame = (inputs: readonly RoutedEntityInput[]): RoutedEntityInput[] =>
  inputs.map(input => {
    const copy = structuredClone(input);
    copy.sourceRuntimeFrame = {
      height: (input.sourceRuntimeFrame?.height ?? 0) + 10,
      timestamp: (input.sourceRuntimeFrame?.timestamp ?? START) + 10,
    };
    return copy;
  });

const resignHubProposal = async (
  hub: ReturnType<typeof setup>['hub'],
  input: RoutedEntityInput,
): Promise<void> => {
  for (const tx of input.entityTxs ?? []) {
    if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
    const hubEntityId = tx.data.fromEntityId;
    const hubSignerId = hubEntityId === hub.source.id ? hub.source.signer : hub.target.signer;
    tx.data.proposal.frame.stateHash = computeFrameHash(tx.data.proposal.frame);
    const [hanko] = await signEntityHashes(hub.env, hubEntityId, hubSignerId, [tx.data.proposal.frame.stateHash]);
    tx.data.proposal.frameHanko = hanko!;
  }
};

const userAccountHeight = (user: ReturnType<typeof setup>['user'], leg: 'source' | 'target') =>
  [...user.env.state.eReplicas.values()]
    .find(r => r.entityId === user[leg].id)!.state.accounts.values().next().value!.currentHeight;

// Delayed transport duplicate after both user legs committed and closed past the opening height.
test('an already-committed opening pair replayed after both legs advanced raises no incident', async () => {
  const { hub, user, run, settle, openingInputs, inbound } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  const replayed = replayWithNextSourceFrame(openingInputs);
  const selected = selectMatchedCrossJAccountInputPairs(user.env, replayed);
  expect(selected.rejectedLegs).toEqual([]);
  expect(selected.inputs.map(input => input.atomicCrossJurisdictionPair)).toEqual([undefined, undefined]);
  const inboundBefore = inbound.queue.length;
  await run(user.env, replayed);
  expect(inbound.queue.length).toBe(inboundBefore);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
});

// Real mixed ('ancestor', 'current') duplicate: only user.source advanced past opening height; user.target stays at height 1.
test('an already-committed opening pair replayed after one leg advanced raises no incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  const openHeight = userAccountHeight(user, 'target');
  await run(user.env, [{ entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] }]);
  await settle();
  expect(userAccountHeight(user, 'source')).toBeGreaterThan(openHeight);
  expect(userAccountHeight(user, 'target')).toBe(openHeight);
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first']));
  const replayed = replayWithNextSourceFrame(openingInputs);
  const selected = selectMatchedCrossJAccountInputPairs(user.env, replayed);
  expect(selected.rejectedLegs).toEqual([]);
  expect(selected.inputs.map(input => input.atomicCrossJurisdictionPair)).toEqual([undefined, undefined]);
  await run(user.env, replayed);
  await settle();
  expect(committedPulls(hub, user)).toEqual(Array(4).fill(['first']));
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
});

// Delayed transport duplicate of a close proposal pair after both user legs advanced past the close height.
test('an already-committed close pair replayed after both legs advanced does not throw or alarm', async () => {
  const { hub, user, run, settle, outbound, inbound } = await closeInFlight(async () => []);
  const envelopes = dispatch(outbound);
  const pair = envelopes.find(e => e.atomicCrossJurisdictionPair?.phase === 'proposal')!;
  const closeInputs = receive(outbound, pair);
  await run(user.env, [...envelopes.filter(e => e !== pair).flatMap(e => receive(outbound, e)), ...closeInputs]);
  await settle();
  await run(user.env, [
    { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id, AMOUNT + 10n)] },
    { entityId: user.target.id, signerId: user.target.signer, entityTxs: [extendCredit(hub.target.id, AMOUNT + 10n)] },
  ]);
  await settle();
  const replayed = replayWithNextSourceFrame(closeInputs);
  const selected = selectMatchedCrossJAccountInputPairs(user.env, replayed);
  expect(selected.rejectedLegs).toEqual([]);
  expect(selected.inputs.map(input => input.atomicCrossJurisdictionPair)).toEqual([undefined, undefined]);
  const inboundBefore = inbound.queue.length;
  await run(user.env, replayed);
  expect(inbound.queue.length).toBe(inboundBefore);
  await settle();
  expect(committedPulls(hub, user)).toEqual([[], [], [], []]);
  expect(uncommitted(hub, user)).toEqual([]);
  expect(incidentCount(hub, user)).toEqual([0, 0]);
});

// Adversarial control: a never-committed proposal stamped with height < currentFrame.height must still be rejected.
test('a forged uncommitted opening pair at an ancestor height still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  const forgedRouteHash = `0x${'ab'.repeat(32)}`;
  const forgedFullHash = `0x${'cd'.repeat(32)}`;
  const forgedPartialRoot = `0x${'ef'.repeat(32)}`;
  const forgedPairKey = `proposal\u0000open\u0000forged-never-committed\u0000${forgedRouteHash}\u0001open\u0000forged-never-committed\u0000${forgedRouteHash}`;
  const forged = await Promise.all(replayWithNextSourceFrame(openingInputs).map(async input => {
    const copy = structuredClone(input);
    copy.atomicCrossJurisdictionPair = { phase: 'proposal', pairKey: forgedPairKey };
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
      for (const accountTx of tx.data.proposal.frame.accountTxs) {
        if (accountTx.type === 'cross_pull_lock' && accountTx.data.crossJurisdiction) {
          accountTx.data.fullHash = forgedFullHash;
          accountTx.data.partialRoot = forgedPartialRoot;
          accountTx.data.crossJurisdiction.orderId = 'forged-never-committed';
          accountTx.data.crossJurisdiction.routeHash = forgedRouteHash;
          if (accountTx.data.crossJurisdictionRoute) {
            accountTx.data.crossJurisdictionRoute.orderId = 'forged-never-committed';
            accountTx.data.crossJurisdictionRoute.routeHash = forgedRouteHash;
            if (accountTx.data.crossJurisdictionRoute.sourcePull) {
              accountTx.data.crossJurisdictionRoute.sourcePull.fullHash = forgedFullHash;
              accountTx.data.crossJurisdictionRoute.sourcePull.partialRoot = forgedPartialRoot;
            }
            if (accountTx.data.crossJurisdictionRoute.targetPull) {
              accountTx.data.crossJurisdictionRoute.targetPull.fullHash = forgedFullHash;
              accountTx.data.crossJurisdictionRoute.targetPull.partialRoot = forgedPartialRoot;
            }
          }
        }
      }
    }
    await resignHubProposal(hub, copy);
    return copy;
  }));
  await run(user.env, forged);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(1);
  const incident = [...user.env.infrastructure!.securityIncidents!.values()][0];
  expect(incident?.code).toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
  expect(incident?.summary).toContain('opening-authorization-absent');
  expect(committedPulls(user)).toEqual([[], []]);
});

// Per-field adversarial control (opening): real committed orderId/routeHash with mutated pull amount.
test('a replayed ancestor opening pair with a mutated amount still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  const tampered = await Promise.all(replayWithNextSourceFrame(openingInputs).map(async (input, index) => {
    if (index !== 0) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
      for (const accountTx of tx.data.proposal.frame.accountTxs) {
        if (accountTx.type === 'cross_pull_lock') accountTx.data.amount += 1n;
      }
    }
    await resignHubProposal(hub, copy);
    return copy;
  }));
  await run(user.env, tampered);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(1);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
  expect(committedPulls(user)).toEqual([[], []]);
});

// Per-field adversarial control (close): real committed orderId/routeHash with mutated close proof fillRatio.
test('a replayed ancestor close pair with a mutated close proof still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, outbound } = await closeInFlight(async () => []);
  const envelopes = dispatch(outbound);
  const pair = envelopes.find(e => e.atomicCrossJurisdictionPair?.phase === 'proposal')!;
  const closeInputs = receive(outbound, pair);
  await run(user.env, [...envelopes.filter(e => e !== pair).flatMap(e => receive(outbound, e)), ...closeInputs]);
  await settle();
  await run(user.env, [
    { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id, AMOUNT + 10n)] },
    { entityId: user.target.id, signerId: user.target.signer, entityTxs: [extendCredit(hub.target.id, AMOUNT + 10n)] },
  ]);
  await settle();
  const tampered = await Promise.all(replayWithNextSourceFrame(closeInputs).map(async (input, index) => {
    if (index !== 0) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
      for (const accountTx of tx.data.proposal.frame.accountTxs) {
        if (accountTx.type === 'cross_pull_close') accountTx.data.proof.fillRatio += 1;
      }
    }
    await resignHubProposal(hub, copy);
    return copy;
  }));
  await run(user.env, tampered);
  expect(user.env.infrastructure?.securityIncidents?.size ?? 0).toBe(1);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
  expect(committedPulls(user)).toEqual([[], []]);
});

// Each Account checks only its own leg, so the hub can sign two equal proofs that misstate the other one.
test('a first close pair that misstates one leg is refused whole and the user keeps running', async () => {
  for (const field of ['cumulativeSourceAmount', 'cumulativeTargetAmount'] as const) {
    const { hub, user, run, outbound } = await closeInFlight(async () => []);
    const envelopes = dispatch(outbound);
    const pair = envelopes.find(e => e.atomicCrossJurisdictionPair?.phase === 'proposal')!;
    const before = committedPulls(user);
    const misstated = await Promise.all(receive(outbound, pair).map(async input => {
      const copy = structuredClone(input);
      for (const tx of copy.entityTxs ?? []) {
        if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
        for (const accountTx of tx.data.proposal.frame.accountTxs) {
          if (accountTx.type === 'cross_pull_close') accountTx.data.proof[field] += 1n;
        }
      }
      await resignHubProposal(hub, copy);
      return copy;
    }));
    await run(user.env, misstated);
    expect(committedPulls(user)).toEqual(before);
    await run(user.env, [
      { entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id, AMOUNT + 10n)] },
    ]);
  }
});

// Cryptographic adversarial control: valid committed tx subset wrapped in a bad Hanko signature.
test('a replayed ancestor opening pair with a tampered frameHanko still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  const tampered = replayWithNextSourceFrame(openingInputs).map((input, index) => {
    if (index !== 1) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame' && tx.data.proposal.frameHanko) {
        const raw = tx.data.proposal.frameHanko;
        tx.data.proposal.frameHanko = `${raw.slice(0, -2)}${raw.endsWith('00') ? '11' : '00'}`;
      }
    }
    return copy;
  });
  await run(user.env, tampered);
  expect(incidentCount(hub, user)).toEqual([0, 1]);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
});

// Cryptographic adversarial control: valid signed fake stateHash mismatches recomputed Merkle frame hash.
test('a replayed ancestor opening pair with a tampered stateHash still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  const fakeHash = `0x${'22'.repeat(32)}`;
  const [fakeHanko] = await signEntityHashes(hub.env, hub.target.id, hub.target.signer, [fakeHash]);
  const tampered = replayWithNextSourceFrame(openingInputs).map((input, index) => {
    if (index !== 1) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') {
        tx.data.proposal.frame.stateHash = fakeHash;
        tx.data.proposal.frameHanko = fakeHanko!;
      }
    }
    return copy;
  });
  await run(user.env, tampered);
  expect(incidentCount(hub, user)).toEqual([0, 1]);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
});

// Bundled ACK guard: an ancestor proposal carrying a non-predecessor ACK (height >= proposal.frame.height) must never be stripped.
test('a replayed ancestor opening pair carrying a live bundled ACK still raises a structural mismatch incident', async () => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
  await settle();
  const tampered = replayWithNextSourceFrame(openingInputs).map((input, index) => {
    if (index !== 0) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') {
        tx.data.ack = {
          height: tx.data.proposal.frame.height,
          frameHash: tx.data.proposal.frame.stateHash,
          frameHanko: tx.data.proposal.frameHanko!,
        };
      }
    }
    return copy;
  });
  await run(user.env, tampered);
  expect(incidentCount(hub, user)).toEqual([0, 1]);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
});

// Exact-height ('current', 'current') replays keep their atomicCrossJurisdictionPair marker intact.
test('an exact-height committed opening replay retains its atomic marker', async () => {
  const { user, openingInputs } = await captureOpeningPair();
  const selected = selectMatchedCrossJAccountInputPairs(user.env, replayWithNextSourceFrame(openingInputs));
  expect(selected.rejectedLegs).toEqual([]);
  expect(selected.pairs).toEqual([]);
  expect(selected.inputs.map(input => input.atomicCrossJurisdictionPair?.phase)).toEqual(['proposal', 'proposal']);
});

// Adversarial control isolating the lock amount, the route terms and the Pull deadline (re-signed with real Hub key).
test.each(['amount', 'sourceAmount', 'targetAmount', 'createdAt', 'sourcePullDeadline'] as const)(
  'a replayed ancestor opening pair with a mutated source lock %s still raises a structural mismatch incident',
  async field => {
    const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
    await run(hub.env, [{ entityId: hub.source.id, signerId: hub.source.signer, entityTxs: [clear('first')] }]);
    await settle();
    const tampered = await Promise.all(replayWithNextSourceFrame(openingInputs).map(async input => {
      const copy = structuredClone(input);
      let touched = false;
      for (const tx of copy.entityTxs ?? []) {
        if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
        for (const accountTx of tx.data.proposal.frame.accountTxs) {
          if (accountTx.type === 'cross_pull_lock' && accountTx.data.crossJurisdiction.leg === 'source') {
            const route = accountTx.data.crossJurisdictionRoute;
            if (field === 'amount') accountTx.data.amount += 1n;
            else if (field === 'sourceAmount') route.source.amount += 1n;
            else if (field === 'targetAmount') route.target.amount += 1n;
            else if (field === 'createdAt') route.createdAt += 1;
            else if (route.sourcePull) route.sourcePull.deadline += 1;
            touched = true;
          }
        }
      }
      if (touched) await resignHubProposal(hub, copy);
      return copy;
    }));
    await run(user.env, tampered);
    expect(incidentCount(hub, user)).toEqual([0, 1]);
    expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
      .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
  },
);

// Mixed ('ancestor', 'current') adversarial controls: tampered or live-ACK 'current' leg must reject the whole pair.
test.each(['frameHanko', 'liveAck'] as const)('a mixed ancestor+current pair with tampered current %s rejects atomically', async mode => {
  const { hub, user, run, settle, openingInputs } = await captureOpeningPair();
  const openHeight = userAccountHeight(user, 'target');
  await run(user.env, [{ entityId: user.source.id, signerId: user.source.signer, entityTxs: [extendCredit(hub.source.id)] }]);
  await settle();
  expect(userAccountHeight(user, 'source')).toBeGreaterThan(openHeight);
  expect(userAccountHeight(user, 'target')).toBe(openHeight);
  const tampered = replayWithNextSourceFrame(openingInputs).map(input => {
    if (input.entityId !== user.target.id) return input;
    const copy = structuredClone(input);
    for (const tx of copy.entityTxs ?? []) {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
      if (mode === 'frameHanko' && tx.data.proposal.frameHanko) {
        const raw = tx.data.proposal.frameHanko;
        tx.data.proposal.frameHanko = `${raw.slice(0, -2)}${raw.endsWith('00') ? '11' : '00'}`;
      } else if (mode === 'liveAck') {
        tx.data.ack = {
          height: tx.data.proposal.frame.height,
          frameHash: tx.data.proposal.frame.stateHash,
          frameHanko: tx.data.proposal.frameHanko!,
        };
      }
    }
    return copy;
  });
  await run(user.env, tampered);
  expect(incidentCount(hub, user)).toEqual([0, 1]);
  expect([...user.env.infrastructure!.securityIncidents!.values()][0]?.code)
    .toBe('CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH');
});
