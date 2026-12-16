import { expect, test } from 'bun:test';

import { buildCertifiedEntityHeadPlan, applyCertifiedEntityHeadPlan } from '../../../entity/consensus/certified-head-plan';
import { generateLazyEntityId } from '../../../entity/factory';
import { cloneCrossJurisdictionRoute, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { applyRuntimeInput, createEmptyEnv, admitAtomicCrossJAccountInputs } from '../../../runtime';
import { groupAtomicCrossJAdmissionOutputs } from '../../../runtime/delivery/pending';
import { enqueueSiblingLegResend } from '../../../runtime/mempool/propose-accounts-now';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { RoutedEntityInput, RuntimeReplica } from '../../../runtime/types';
import {
  addReplica, getTestAccountForWrite, installJurisdictions, jref, makeJurisdiction, makeState, putTestAccountDelta, registerTestSigner,
} from '../../helpers/cross-j';

const AMOUNT = 1_000n;
const START = 10_000;

const sourceJ = makeJurisdiction('Source', 1, '11', '12');
const targetJ = makeJurisdiction('Target', 8453, '21', '22');

const makeRuntime = (name: string, workers: number) => {
  const env = createEmptyEnv(`overlap-${name}`);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = START;
  installJurisdictions(env, sourceJ, targetJ);
  for (const replica of env.state.jReplicas.values()) {
    Object.assign(replica, {
      blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 0, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 },
    });
  }
  const authority = workers > 0 ? new TsAccountWorkerAuthority(env, workers) : undefined;
  if (authority) {
    env.accountAuthorityExecutionMode = 'cutover';
    env.accountAuthorityEntityStageProvider = authority.provider;
  }
  const identity = (role: string) => {
    const signer = registerTestSigner(env, 'overlap', `${name}-${role}`);
    return { env, signer, id: generateLazyEntityId([signer], 1n).toLowerCase() };
  };
  return { env, authority, source: identity('source'), target: identity('target') };
};

/** The user can pay exactly `credit` on the source Account, where it is LEFT. */
const setup = (workers: number, credit = AMOUNT) => {
  const hub = makeRuntime('hub', workers);
  const user = makeRuntime('user', workers);
  if (user.source.id > hub.source.id) throw new Error('OVERLAP_USER_MUST_BE_LEFT');
  const routes = ['first', 'second'].map(orderId => withCanonicalCrossJurisdictionRouteHash({
    orderId, makerEntityId: user.source.id, hubEntityId: hub.source.id, bookOwnerEntityId: hub.source.id,
    sourceSignerId: user.source.signer, sourceHubSignerId: hub.source.signer,
    targetHubSignerId: hub.target.signer, targetSignerId: user.target.signer, bookHubSignerId: hub.source.signer,
    sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    source: { jurisdiction: jref(sourceJ), entityId: user.source.id, counterpartyEntityId: hub.source.id, tokenId: 1, amount: AMOUNT },
    target: { jurisdiction: jref(targetJ), entityId: hub.target.id, counterpartyEntityId: user.target.id, tokenId: 1, amount: AMOUNT },
    status: 'intent', createdAt: START, updatedAt: START, expiresAt: 600_000,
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
    const intents = new Map(routes.map(route => [route.orderId, cloneCrossJurisdictionRoute(route)]));
    if (self === hub.source) state.crossJurisdictionSwaps = intents;
    if (self.env === user.env) state.crossJurisdictionAuthorizations = intents;
    addReplica(self.env, state, self.signer);
    const peerRuntimeId = (self.env === hub.env ? user : hub).env.runtimeId!;
    self.env.infrastructure!.verifiedProfileRoutes ??= new Map();
    self.env.infrastructure!.verifiedProfileRoutes.set(peer.id, {
      runtimeId: peerRuntimeId, runtimeSignerId: peer.signer, runtimeEncPubKey: '', lastUpdated: START,
    });
  }
  for (const { env } of [hub, user]) applyCertifiedEntityHeadPlan(env, buildCertifiedEntityHeadPlan(env));
  return { hub, user };
};

/** Deliver committed outputs the way dispatch does: whole cohorts in order, nothing past an incomplete one. */
const createWire = (hub: RuntimeReplica, user: RuntimeReplica) => {
  type Lane = { from: RuntimeReplica; to: RuntimeReplica; queue: RoutedEntityInput[] };
  const lanes: Lane[] = [hub, user].flatMap(from => [hub, user].map(to => ({ from, to, queue: [] })));
  const owns = (env: RuntimeReplica, entityId: string) =>
    [...env.state.eReplicas.values()].some(replica => replica.entityId === entityId);
  const run = async (env: RuntimeReplica, entityInputs: RoutedEntityInput[]): Promise<void> => {
    const { entityOutbox } = await applyRuntimeInput(env, { runtimeTxs: [], entityInputs });
    for (const output of entityOutbox) {
      const lane = lanes.find(({ from, to }) => from === env && owns(to, output.entityId))!;
      lane.queue.push({
        ...structuredClone(output), from: env.runtimeId!, runtimeId: lane.to.runtimeId!,
        sourceRuntimeFrame: { height: env.state.height, timestamp: env.state.timestamp },
      });
    }
  };
  const deliver = async (lane: Lane): Promise<boolean> => {
    const units = groupAtomicCrossJAdmissionOutputs(lane.queue);
    const blocked = units.findIndex(unit => !unit.complete);
    const ready = blocked < 0 ? units : units.slice(0, blocked);
    lane.queue = blocked < 0 ? [] : units.slice(blocked).flatMap(unit => unit.outputs);
    if (blocked >= 0) for (const leg of units[blocked]!.outputs) enqueueSiblingLegResend(lane.from, leg);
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
  return { run, settle };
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
const extendCredit = (counterpartyEntityId: string): EntityTx =>
  ({ type: 'extendCredit', data: { counterpartyEntityId, tokenId: 1, amount: 5n } });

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
