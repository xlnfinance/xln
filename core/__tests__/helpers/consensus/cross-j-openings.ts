import { createOrderbookExtState } from '../../../books/swap/types';
import { armCrossJurisdictionRoute, storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { expect } from 'bun:test';
import { getBytes } from 'ethers';

import { normalizeAccountCreditPolicyRecord } from '../../../account/credit-policy';
import type { AccountCreditorPolicyRecord } from '../../../account/credit-policy/types';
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
import { deriveEntityEncryptionPrivateKey } from '../../../runtime/registration/entity-creation/crypto';
import { signRuntimeEntityInputsEnvelope } from '../../../runtime/admit/entity-input-envelope-auth';
import { restoreOutboundAckPairs, validateInboundP2PEntityInputsEnvelope } from '../../../runtime/delivery/topology/entity-routing';
import { dispatchEntityOutputs } from '../../../runtime/delivery/dispatch';
import { validateDeliverableEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import { createRuntimeRoutingApi } from '../../../runtime/loop/loop-routing';
import { notifyRuntimeStateChanged } from '../../../runtime/frame/notifications';
import { buildPendingNetworkOutputs, groupAtomicCrossJAdmissionOutputs, pruneSettledOutputs } from '../../../runtime/delivery/pending';
import { enqueueSiblingLegResend } from '../../../runtime/mempool/propose-accounts-now';
import { applyEntityHeightDurabilityBarrier } from '../../../runtime/mempool/entity-height-barrier';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../runtime/mempool/scheduled-wake';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { RoutedEntityInput, RuntimeInput, RuntimeReplica, RuntimeEntityInputsEnvelope, RuntimeTx } from '../../../runtime/types';
import {
  addReplica, getTestAccountForWrite, installJurisdictions, jref, makeJurisdiction, makeState, putTestAccountDelta,
} from '../cross-j';

export const AMOUNT = 1_000n;
export const START = 10_000;
/** An order has no term, so everything after this moment works as on the first day. */
export const YEARS_LATER = START + 200_000_000_000;

export const sourceJ = makeJurisdiction('Source', 1, '11', '12');
export const targetJ = makeJurisdiction('Target', 8453, '21', '22');

export const makeEnv = (seed: string, ...stacks: (typeof sourceJ)[]) => {
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = START;
  installJurisdictions(env, sourceJ, targetJ, ...stacks);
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

/** The user can pay exactly `credit` on the source Account. */
export const setup = (
  workers: number, credit = AMOUNT, orderIds = ['first', 'second'],
  { hubSeed, userSeed, cohost, targetLimit, targetPolicy, withBook, tokenId = 1, amount = AMOUNT, stacks = [sourceJ, targetJ],
    userIsLeft = { source: true } }: {
    hubSeed?: string; userSeed?: string; cohost?: { hub: RuntimeReplica; user: RuntimeReplica }; withBook?: boolean;
    /** The most that the user lets the Hub owe on the target Account. */
    targetLimit?: bigint;
    targetPolicy?: AccountCreditorPolicyRecord; tokenId?: number; amount?: bigint;
    /** The user's side of each Account. LEFT wins a height that both sides propose. */
    userIsLeft?: { source: boolean; target?: boolean };
    /** The stacks of the source and the target leg. The Hub on the lower chain id keeps the book. */
    stacks?: readonly [typeof sourceJ, typeof targetJ];
  } = {},
) => {
  const [sourceStack, targetStack] = stacks;
  const [hubName, userName] = cohost ? ['other-hub', 'other-user'] : ['hub', 'user'];
  const hub = makeRuntime(hubName, workers, cohost?.hub ?? (hubSeed ? makeEnv(hubSeed) : undefined));
  const user = makeRuntime(userName, workers, cohost?.user ?? (userSeed ? makeEnv(userSeed) : undefined));
  for (const leg of ['source', 'target'] as const) {
    if (userIsLeft[leg] === undefined || userIsLeft[leg] === user[leg].id < hub[leg].id) continue;
    // The lower id is LEFT, so the two parties of this Account trade their identities.
    [hub[leg], user[leg]] = [{ ...user[leg], env: hub.env }, { ...hub[leg], env: user.env }];
    registerSignerKey(hub.env, hub[leg].signer, deriveSignerKeySync('overlap', `${userName}-${leg}`));
    registerSignerKey(user.env, user[leg].signer, deriveSignerKeySync('overlap', `${hubName}-${leg}`));
  }
  const routes = orderIds.map(orderId => withCanonicalCrossJurisdictionRouteHash({
    orderId,
    sourceSignerId: user.source.signer, sourceHubSignerId: hub.source.signer,
    targetHubSignerId: hub.target.signer, targetSignerId: user.target.signer,
    source: { jurisdiction: jref(sourceStack), entityId: user.source.id, counterpartyEntityId: hub.source.id, tokenId, amount },
    target: { jurisdiction: jref(targetStack), entityId: hub.target.id, counterpartyEntityId: user.target.id, tokenId, amount },
    status: 'intent', createdAt: START, updatedAt: START,
  }));
  for (const [self, peer, jurisdiction] of [
    [hub.source, user.source, sourceStack], [hub.target, user.target, targetStack],
    [user.source, hub.source, sourceStack], [user.target, hub.target, targetStack],
  ] as const) {
    const state = makeState(self.id, self.signer, jurisdiction, peer.id);
    Object.assign(state, { height: 0, prevFrameHash: 'genesis' });
    state.profile.isHub = self.env === hub.env;
    if (withBook && self === hub.source) {
      const stack = hub.env.state.jReplicas.get(sourceStack.name);
      if (!stack) throw new Error('Missing source stack');
      stack.tokenRegistry = [{
        tokenId: 1, tokenType: 1, externalTokenId: 0n, address: '0x' + 'a1'.repeat(20),
        symbol: 'USDC', name: 'USD Coin', decimals: 6,
      }];
      state.orderbookExt = createOrderbookExtState({
        entityId: self.id, name: 'source hub', minTradeSize: 0n, referenceTokenId: 1, usdQuoteAuthorityEntityId: self.id,
        spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
      });
    }
    const account = getTestAccountForWrite(state, peer.id);
    account.proofHeader.nextProofNonce = 1;
    const delta = { ...account.state.deltas.get(1)!, tokenId };
    const userLimit = account.state.leftEntity === user.source.id ? 'leftCreditLimit' : 'rightCreditLimit';
    putTestAccountDelta(account, jurisdiction === sourceStack ? { ...delta, [userLimit]: credit } : delta);
    if (self === user.target && targetPolicy) state.accountCreditPolicies = { [hub.target.id]: targetPolicy };
    if (self === user.target && targetLimit !== undefined) {
      state.accountCreditPolicies = {
        [hub.target.id]: normalizeAccountCreditPolicyRecord({
          usdCreditLimitMinor: null, tokenHardLimits: { 1: targetLimit },
        }, START),
      };
    }
    const intents = new Map(routes.map(route => [route.orderId, cloneCrossJurisdictionRoute(route)]));
    if (self === hub.source) for (const route of intents.values()) storeCrossJurisdictionRoute(state, route);
    if (self.env === user.env) {
      state.crossJurisdictionAuthorizations = intents;
      for (const permission of intents.values()) armCrossJurisdictionRoute(state, permission);
    }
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

export type Sides = ReturnType<typeof setup>;
/** One Entity of one side, with the Runtime that runs it. */
export type Party = Sides['user']['source'];

/**
 * Deliver committed outputs the way dispatch does: in order, except what an incomplete half holds back.
 * A twin starts equal to its Runtime and replays every logged frame of it.
 */
export const createWire = (
  hub: RuntimeReplica, user: RuntimeReplica,
  twins: { hub?: RuntimeReplica | undefined; user?: RuntimeReplica | undefined } = {},
) => {
  type Lane = { from: RuntimeReplica; to: RuntimeReplica; queue: RoutedEntityInput[] };
  const lanes: Lane[] = [hub, user].flatMap(from => [hub, user].map(to => ({ from, to, queue: [] })));
  const owns = (env: RuntimeReplica, entityId: string) =>
    [...env.state.eReplicas.values()].some(replica => replica.entityId === entityId);
  /** As the Runtime loop does: the barrier selects the inputs of one frame, the rest waits for the next one. */
  const run = async (env: RuntimeReplica, entityInputs: RoutedEntityInput[], runtimeTxs: RuntimeTx[] = []): Promise<void> => {
    const selected: RuntimeInput = { runtimeTxs, entityInputs };
    const waiting: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    applyEntityHeightDurabilityBarrier(env, selected, waiting, START);
    const { height, timestamp } = env.state;
    const live = await applyRuntimeInput(env, selected);
    const { entityOutbox } = live;
    const twin = env === user ? twins.user : env === hub ? twins.hub : undefined;
    // Replay only the inputs and decision contexts that reach the WAL. An input that made no frame leaves no row there.
    if (twin && env.state.height > height) {
      twin.state.timestamp = timestamp;
      writeRuntimeMetadata(twin, ENV_REPLAY_MODE_KEY, true);
      twin.infrastructure!.replayEntityContexts = structuredClone(live.entityContexts);
      const replay = await applyRuntimeInput(twin, structuredClone(live.appliedRuntimeInput));
      expect([...replay.entityContexts.keys()]).toEqual([...live.entityContexts.keys()]);
      expect(replay.entityOutbox).toEqual(entityOutbox);
      expect(computeCanonicalStateHashFromEnv(twin)).toBe(computeCanonicalStateHashFromEnv(env));
    }
    for (const output of entityOutbox) {
      const lane = lanes.find(({ from, to }) => from === env && owns(to, output.entityId))!;
      lane.queue.push({
        ...structuredClone(output), from: env.runtimeId!, runtimeId: lane.to.runtimeId!,
        sourceRuntimeFrame: { height: env.state.height, timestamp: env.state.timestamp },
      });
    }
    const next = [...live.deferredEntityInputs, ...waiting.entityInputs];
    if (next.length > 0) await run(env, next);
  };
  const deliver = async (lane: Lane): Promise<boolean> => {
    const outputs = buildPendingNetworkOutputs(pruneSettledOutputs(lane.from, lane.queue)).map(row => validateDeliverableEntityInput(row));
    restoreOutboundAckPairs(lane.from, outputs);
    const units = groupAtomicCrossJAdmissionOutputs<RoutedEntityInput>(outputs);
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

export const committedPulls = (...sides: { env: RuntimeReplica }[]) => sides.flatMap(({ env }) =>
  [...env.state.eReplicas.values()].map(({ state }) =>
    [...state.accounts.values()].flatMap(account => [...account.state.pulls?.values() ?? []])
      .map(pull => pull.crossJurisdiction!.orderId).sort()));

export const uncommitted = (...sides: { env: RuntimeReplica }[]) => sides.flatMap(({ env }) =>
  [...env.state.eReplicas.values()].flatMap(({ state }) =>
    [...state.accounts.values()].flatMap(account =>
      [...account.mempool, ...account.pendingFrame?.accountTxs ?? []].map(tx => tx.type))));

export const clear = (orderId: string): EntityTx =>
  ({ type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } });
export const extendCredit = (counterpartyEntityId: string, amount = 5n): EntityTx =>
  ({ type: 'extendCredit', data: { counterpartyEntityId, tokenId: 1, amount } });

export const restart = async (side: ReturnType<typeof makeRuntime>) => {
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

export const statusOf = (env: RuntimeReplica, orderId: string) => [...env.state.eReplicas.values()].map(({ state }) =>
  state.crossJurisdictionSwaps?.get(orderId)?.status);
export const accountStatuses = (env: RuntimeReplica) => [...env.state.eReplicas.values()].flatMap(({ state }) =>
  [...state.accounts.values()].map(({ status }) => status ?? 'active'));
export const fillHalf = (orderId: string): EntityTx => ({ type: 'crossJurisdictionFillNotice', data: {
  orderId, fillSeq: 1,
  cumulativeExecutionSourceAmount: AMOUNT * 32_768n / 65_535n, cumulativeExecutionTargetAmount: AMOUNT * 32_768n / 65_535n,
} });

/** Both Runtimes sleep until `at`; then each wakes the Entities whose deadlines came due. */
export const wakeAt = async (run: ReturnType<typeof createWire>['run'], envs: RuntimeReplica[], at: number): Promise<void> => {
  for (const env of envs) env.state.timestamp = at;
  for (const env of envs) {
    refreshScheduledWakeIndex(env);
    await run(env, createDueScheduledWakeInputs(env, at) as RoutedEntityInput[]);
  }
};

export const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged });
export type Lane = ReturnType<typeof createWire>['lanes'][number];
export const dispatch = (lane: Lane, ready: boolean | 'pair-only' = true) => {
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
export const dispatchPair = (lane: Lane) => {
  const envelopes = dispatch(lane);
  expect(envelopes.map(e => e.entityInputs.length)).toEqual([2]);
  return envelopes[0]!;
};
export const receive = (lane: Lane, envelope: RuntimeEntityInputsEnvelope) =>
  validateInboundP2PEntityInputsEnvelope(lane.to, lane.from.runtimeId!, envelope, routing.getRuntimeEntityRoutingDeps());

/** What this Runtime answered to the proposals of the other: an ACK, or the unchanged state signed again. */
export const answers = (lane: Lane): string[] => lane.queue.flatMap(row => row.entityTxs ?? []).flatMap(tx => {
  if (tx.type !== 'accountInput') return [];
  if (tx.data.kind === 'dispute') return [`refused:${tx.data.fromEntityId}`];
  return accountInputAck(tx.data) ? [`signed:${tx.data.fromEntityId}`] : [];
}).sort();

export const incidentCount = (...sides: { env: RuntimeReplica }[]) =>
  sides.map(({ env }) => env.infrastructure?.securityIncidents?.size ?? 0);
