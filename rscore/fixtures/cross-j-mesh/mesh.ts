/**
 * Orders between several networks: one Hub Runtime with an Entity on each, one Runtime with all users. The frame
 * builder of the Runtime loop makes the wakes and `mix` picks what comes next. The vector keeps what reached the
 * Hub and what it wrote, so an engine that wakes, orders or stops differently cannot pass.
 */
import { computeAccountStateRoot } from '../../../core/account/commitment/state-root';
import { requireAccountClauseEvaluatorAddress } from '../../../core/account/consensus/helpers';
import { applyCertifiedEntityHeadPlan, buildCertifiedEntityHeadPlan } from '../../../core/entity/consensus/certified-head-plan';
import {
  computeCanonicalEntityConsensusStateHash,
  computeEntityAccountValueHash,
  computeEntityConsensusSectionDigestsCold,
} from '../../../core/entity/consensus/state-root';
import { generateLazyEntityId } from '../../../core/entity/factory';
import type { EntityState } from '../../../core/entity/types';
import { advanceEntityCommandNonce, buildSignedEntityCommand } from '../../../core/entity/command';
import { signedEntityCommandTx } from '../../../core/entity/command/command-codec';
import { withCanonicalCrossJurisdictionRouteHash } from '../../../core/extensions/cross-j';
import { computeCanonicalStateHashFromEnv } from '../../../core/node/storage/canonical-hash';
import { storageRefsFromOverlay } from '../../../core/node/storage/schema/overlay-docs';
import { admitAtomicCrossJAccountInputs, applyRuntimeInput, createEmptyEnv } from '../../../core/runtime';
import {
  buildPendingNetworkOutputs,
  groupAtomicCrossJAdmissionOutputs,
  isTriggerOnlyOutput,
  pruneSettledOutputs,
} from '../../../core/runtime/delivery/pending';
import { restoreOutboundAckPairs } from '../../../core/runtime/delivery/topology/entity-routing';
import { validateDeliverableEntityInput } from '../../../core/runtime/delivery/topology/routing-validation';
import { buildRuntimeFrameInput, collectReplicaMempoolWakeInputs } from '../../../core/runtime/mempool/work';
import { clearRuntimeFrameEvents } from '../../../core/runtime/observability/env-events';
import { beginRuntimeParityEvidence, finishRuntimeParityEvidence } from '../../../core/runtime/observability/parity-evidence';
import type { RoutedEntityInput, RuntimeReplica } from '../../../core/runtime/types';
import { ENV_REPLAY_MODE_KEY, writeRuntimeMetadata } from '../../../core/runtime/replica/environment';
import { TsAccountWorkerAuthority } from '../../../core/runtime/workers/account/provider';
import type { EntityTx } from '../../../core/types/entity-tx';
import { safeStringify } from '../../../core/protocol/serialization';
import {
  addReplica, installJurisdictions, jref, makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts,
  registerTestSigner,
} from '../../../core/__tests__/helpers/cross-j';

const SEED = 'rt1';
const TIMESTAMP = 10_000;

/** `from` and `to` number the networks. */
type Order = Readonly<{ id: string; user: string; from: number; to: number; amount: bigint }>;
/** What users order, and what the Hub does in the next frame: it cancels orders and extends credit to a user. */
type Step = Readonly<{ place?: readonly Order[]; cancel?: readonly string[]; credit?: readonly (readonly [network: number, user: string])[] }>;
/** A command that the owner of a Hub signed on another device, `skip` numbers after the committed one. */
type Elsewhere = Readonly<{ frame: number; network: number; skip: number }>;
/** Before the frame `restart` the Hub forgets the wake that it told itself, as a process that starts again does. */
export type Mesh = Readonly<{ name: string; networks: number; mix: number; steps: readonly Step[]; elsewhere?: Elsewhere; restart?: number }>;
type Party = Readonly<{ id: string; signer: string; state: EntityState }>;
type Lane = { from: RuntimeReplica; to: RuntimeReplica; queue: RoutedEntityInput[] };

const order = (id: string, user: string, from: number, to: number, amount: bigint): Order =>
  ({ id, user, from, to, amount: amount * 10n ** 6n });

export const MESHES: readonly Mesh[] = [
  // The Hub still owes a credit when a pair for the same Entity arrives.
  { name: 'an Entity with an input in the queue gets no wake behind it', networks: 2, mix: 347, steps: [
    { place: [order('o0', 'u1', 1, 0, 20n), order('o1', 'u1', 1, 0, 30n)], credit: [[1, 'u1']] },
  ] },
  // The answer of the user waits in the queue of an Entity while its sibling tells it to register the order.
  { name: 'a sibling command runs before an Account input that waits', networks: 2, mix: 134, steps: [
    { place: [order('o0', 'u1', 0, 1, 20n)], credit: [[1, 'u1']] },
  ] },
  // The Hub signed the opening of o1, and its sibling's close of o0 took that number first.
  { name: 'a sibling command takes the number of one that waits', networks: 3, mix: 370, steps: [
    { place: [order('o0', 'u0', 2, 0, 10n), order('o1', 'u0', 2, 1, 10n), order('o2', 'u0', 0, 2, 10n)], credit: [[1, 'u0'], [2, 'u0']] },
  ] },
  // The same, and behind o1 stands a command from another device. Now o1 has its number, so that one is late.
  { name: 'a command from another device keeps its number and is late', networks: 3, mix: 370, steps: [
    { place: [order('o0', 'u0', 2, 0, 10n), order('o1', 'u0', 2, 1, 10n), order('o2', 'u0', 0, 2, 10n)], credit: [[1, 'u0'], [2, 'u0']] },
  ], elsewhere: { frame: 4, network: 2, skip: 1 } },
  // It waits alone in the queue when a sibling command takes its number. A frame for it would be empty.
  { name: 'a command from another device that is late makes no frame', networks: 3, mix: 370, steps: [
    { place: [order('o0', 'u0', 2, 0, 10n), order('o1', 'u0', 2, 1, 10n), order('o2', 'u0', 0, 2, 10n)], credit: [[1, 'u0'], [2, 'u0']] },
  ], elsewhere: { frame: 6, network: 0, skip: 0 } },
  // The Hub opens aa first, although b came first and has the shorter id.
  { name: 'waiting orders open by the text of their ids', networks: 3, mix: 3741, steps: [
    { place: [order('b', 'u0', 1, 2, 20n), order('aa', 'u0', 1, 2, 20n)] },
  ] },
  // One Account of the Hub waits while a command sets up an order in another one.
  { name: 'a setup frame writes no Account that waits', networks: 3, mix: 3369, steps: [
    { place: [order('b', 'u1', 0, 2, 20n), order('aa', 'u1', 0, 1, 30n), order('c', 'u0', 1, 0, 30n)], credit: [[0, 'u1']] },
  ] },
  // o1 waits when only the answer of an Account comes in: the Hub prepares o1 beside it.
  { name: 'a waiting order opens although only an Account input comes', networks: 2, mix: 347, restart: 4, steps: [
    { place: [order('o0', 'u1', 1, 0, 20n), order('o1', 'u1', 1, 0, 30n)], credit: [[1, 'u1']] },
  ] },
  // Two Hub Entities have a prepared order in the queue and wake in one frame: the lower id goes first.
  { name: 'two Entities that wake together go by their ids', networks: 3, mix: 238, steps: [
    { place: [order('c', 'u1', 2, 1, 10n), order('dd', 'u0', 2, 1, 10n)] },
    { place: [order('b', 'u0', 0, 2, 30n), order('aa', 'u1', 2, 1, 20n)], credit: [[0, 'u0'], [2, 'u1'], [2, 'u0']] },
    { credit: [[2, 'u0']] },
  ] },
  // One frame of the first Hub Entity opens dd and trades b: its sibling hears both, a setup and an Account step.
  { name: 'a sibling hears a setup and a fill of one frame', networks: 2, mix: 4762, restart: 4, steps: [
    { place: [order('b', 'u0', 1, 0, 10n), order('aa', 'u0', 0, 1, 20n), order('c', 'u0', 0, 1, 30n), order('dd', 'u0', 0, 1, 20n)], credit: [[1, 'u0']] },
  ] },
];

const runtime = (name: string, networks: readonly ReturnType<typeof makeJurisdiction>[]) => {
  const env = createEmptyEnv(`${SEED}-${name}`);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = TIMESTAMP;
  const workers = new TsAccountWorkerAuthority(env, 1);
  env.accountAuthorityExecutionMode = 'cutover';
  env.accountAuthorityEntityStageProvider = workers.provider;
  installJurisdictions(env, ...networks);
  for (const replica of env.state.jReplicas.values()) {
    replica.tokenRegistry = [{ tokenId: 1, tokenType: 1, externalTokenId: 0n, decimals: 6, symbol: 'USDC', name: 'USDC', address: `0x${'a1'.repeat(20)}` }];
    replica.blockNumber = 0n;
    replica.stateRoot = null;
    replica.mempool = [];
    replica.blockDelayMs = 0;
    replica.lastBlockTimestamp = 0;
    replica.position = { x: 0, y: 0, z: 0 };
  }
  return { env, workers };
};

const projectHub = (env: RuntimeReplica) => ({
  canonicalRuntimeStateHash: computeCanonicalStateHashFromEnv(env),
  entities: [...env.state.eReplicas.values()].map(({ entityId, signerId, state }, index) => ({
    label: `hub-${index}`,
    entityId,
    signerId,
    timestamp: state.timestamp,
    entityEncryptionPublicKey: state.entityEncryptionPublicKey,
    isHub: state.profile.isHub,
    jurisdiction: state.config.jurisdiction,
    crossJurisdictionSwaps: [],
    crossJurisdictionAuthorizations: [],
    accountsRoot: state.accounts.rootHash(),
    entityRoot: computeCanonicalEntityConsensusStateHash(state),
    sectionDigests: computeEntityConsensusSectionDigestsCold(state),
    accounts: [...state.accounts].map(([counterpartyEntityId, account]) => ({
      counterpartyEntityId,
      chainId: account.state.domain.chainId,
      depositoryAddress: account.state.domain.depositoryAddress,
      clauseEvaluatorAddress: requireAccountClauseEvaluatorAddress(env.state, account.state),
      watchSeed: account.state.watchSeed,
      root: computeAccountStateRoot(account.state),
      entityLeaf: computeEntityAccountValueHash(account),
    })),
  })),
});

/** Both Runtimes at their start, with the Accounts that the orders need. */
const openWorld = ({ networks, steps }: Mesh) => {
  const byte = (value: number): string => value.toString(16);
  const jurisdictions = Array.from({ length: networks }, (_, index) =>
    makeJurisdiction(`Net${index}`, index + 1, byte(0x11 + 2 * index), byte(0x12 + 2 * index)));
  const hub = runtime('hub', jurisdictions);
  const user = runtime('user', jurisdictions);
  const party = (env: RuntimeReplica, label: string, network: number): Party => {
    const signer = registerTestSigner(env, SEED, label);
    const id = generateLazyEntityId([signer], 1n).toLowerCase();
    const state = makeState(id, signer, jurisdictions[network]!);
    state.height = 0;
    return { id, signer, state };
  };
  const hubs = jurisdictions.map((_, network) => {
    const entity = party(hub.env, `hub-${network}`, network);
    entity.state.profile.isHub = true;
    return entity;
  });
  const users = new Map<string, Party>();
  const userAt = (label: string, network: number): Party => {
    const key = `${label}-${network}`;
    const known = users.get(key);
    if (known) return known;
    const entity = party(user.env, key, network);
    const peer = hubs[network]!;
    for (const [self, other] of [[entity, peer], [peer, entity]] as const) {
      const account = makeAccount(self.id, other.id, { chainId: network + 1, depositoryAddress: jurisdictions[network]!.depositoryAddress! });
      account.proofHeader.nextProofNonce = 1;
      openWritableEntityAccounts(self.state).set(other.id, account);
    }
    users.set(key, entity);
    return entity;
  };
  const orders = steps.flatMap(step => step.place ?? []);
  for (const { user: label, from, to } of orders) {
    userAt(label, from);
    userAt(label, to);
  }
  for (const [own, peers, runtimeId] of [[hub, [...users.values()], user.env.runtimeId!], [user, hubs, hub.env.runtimeId!]] as const) {
    for (const entity of own === hub ? hubs : users.values()) addReplica(own.env, entity.state, entity.signer);
    own.env.infrastructure!.verifiedProfileRoutes = new Map(peers.map(({ id, signer }) =>
      [id, { runtimeId, runtimeSignerId: signer, runtimeEncPubKey: '', lastUpdated: TIMESTAMP }]));
    applyCertifiedEntityHeadPlan(own.env, buildCertifiedEntityHeadPlan(own.env));
  }
  return { jurisdictions, hub, user, hubs, userAt, orders };
};

/** A process that starts again reads the journal, so it must get the same state and the same waiting commands. */
const replayFrame = async (env: RuntimeReplica, live: RuntimeReplica, result: Awaited<ReturnType<typeof applyRuntimeInput>>): Promise<void> => {
  writeRuntimeMetadata(env, ENV_REPLAY_MODE_KEY, true);
  env.infrastructure!.replayEntityContexts = structuredClone(result.entityContexts);
  const { entityOutbox } = await applyRuntimeInput(env, structuredClone(result.appliedRuntimeInput));
  clearRuntimeFrameEvents(env);
  const seen = (from: RuntimeReplica, outbox: RoutedEntityInput[]): string => safeStringify([
    computeCanonicalStateHashFromEnv(from), outbox,
    [...from.state.eReplicas.values()].map(({ mempool, ownCommands }) => mempool.map(tx => [tx, ownCommands?.has(tx) ?? false])),
  ]);
  if (seen(env, entityOutbox) !== seen(live, result.entityOutbox)) throw new Error(`MESH_REPLAY_DIFFERS:${live.state.height}`);
};

export const executeMesh = async (mesh: Mesh, { replay = false } = {}) => {
  const { name, mix, steps, elsewhere, restart } = mesh;
  let seed = mix;
  const pick = (size: number): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * size);
  };
  const { jurisdictions, hub, user, hubs, userAt, orders } = openWorld(mesh);
  const again = replay ? openWorld(mesh) : undefined;
  const setup = {
    seed: SEED,
    timestamp: TIMESTAMP,
    initial: { hub: projectHub(hub.env) },
  };

  const frames: {
    inputs: RoutedEntityInput[];
    entityFrames: { entityId: string; height: number; hash: string; events: string[] }[];
    writtenAccounts: string[][];
  }[] = [];
  /** What waits for the next frame of a Runtime: inputs that the last one left, and what it tells itself. */
  const queues = new Map([hub.env, user.env].map(env =>
    [env, { deferred: [] as RoutedEntityInput[], own: [] as RoutedEntityInput[] }]));
  const lanes = [hub.env, user.env].flatMap(from => [hub.env, user.env].map((to): Lane => ({ from, to, queue: [] })));
  const owns = (env: RuntimeReplica, entityId: string): boolean =>
    [...env.state.eReplicas.values()].some(replica => replica.entityId === entityId);
  const signElsewhere = ({ network, skip }: Elsewhere): RoutedEntityInput => {
    const { id, signer } = hubs[network]!;
    const chat: EntityTx = { type: 'chat', data: { from: signer, message: 'elsewhere' } };
    let { state } = hub.env.state.eReplicas.get(`${id}:${signer}`)!;
    for (let used = 0; used < skip; used += 1) {
      state = advanceEntityCommandNonce(state, buildSignedEntityCommand(hub.env, state, signer, [chat]));
    }
    return {
      entityId: id, signerId: signer, entityTxs: [signedEntityCommandTx(buildSignedEntityCommand(hub.env, state, signer, [chat]))],
      from: user.env.runtimeId!, runtimeId: hub.env.runtimeId!, sourceRuntimeFrame: { height: 1, timestamp: TIMESTAMP },
    };
  };
  const frame = async (env: RuntimeReplica, arrivals: RoutedEntityInput[]): Promise<void> => {
    const inputs = env === hub.env && elsewhere?.frame === frames.length ? [...arrivals, signElsewhere(elsewhere)] : arrivals;
    const { deferred, own } = queues.get(env)!;
    if (env === hub.env && restart === frames.length) own.splice(0);
    const entityInputs = [...deferred, ...own, ...inputs];
    const selected = buildRuntimeFrameInput(env, { runtimeTxs: [], entityInputs });
    beginRuntimeParityEvidence(env);
    const written: NonNullable<NonNullable<RuntimeReplica['infrastructure']>['currentStorageOverlayMarks']> = new Map();
    env.infrastructure!.currentStorageOverlayMarks = written;
    // The other engine keeps the inputs that it left itself.
    const given = structuredClone([...own, ...inputs]);
    const { height } = env.state;
    const result = await applyRuntimeInput(env, selected);
    const { entityFrames } = finishRuntimeParityEvidence(env);
    clearRuntimeFrameEvents(env);
    if (again && env === hub.env && env.state.height > height) await replayFrame(again.hub.env, env, result);
    if (env === hub.env) {
      frames.push({
        inputs: given,
        entityFrames: entityFrames.map(({ entityId, link }) => ({
          entityId, height: link.frame.height, hash: link.frame.hash, events: link.frame.events.map(event => event.message),
        })),
        writtenAccounts: [...storageRefsFromOverlay([...written.values()]).touchedAccounts.values()]
          .map(({ entityId, counterpartyId }) => [entityId, counterpartyId]),
      });
    }
    queues.set(env, { deferred: [...result.deferredEntityInputs], own: result.entityOutbox.filter(isTriggerOnlyOutput) });
    for (const output of result.entityOutbox) {
      if (isTriggerOnlyOutput(output)) continue;
      const lane = lanes.find(({ from, to }) => from === env && owns(to, output.entityId))!;
      lane.queue.push({
        ...structuredClone(output),
        from: env.runtimeId!,
        runtimeId: lane.to.runtimeId!,
        sourceRuntimeFrame: { height: env.state.height, timestamp: env.state.timestamp },
      });
    }
  };
  const deliver = async (lane: Lane): Promise<void> => {
    const outputs = buildPendingNetworkOutputs(pruneSettledOutputs(lane.from, lane.queue)).map(row => validateDeliverableEntityInput(row));
    restoreOutboundAckPairs(lane.from, outputs);
    const units = groupAtomicCrossJAdmissionOutputs(outputs);
    lane.queue = units.filter(unit => !unit.complete).flatMap(unit => [...unit.outputs]);
    const ready = units.filter(unit => unit.complete);
    let together: RoutedEntityInput[] = [];
    for (const [index, unit] of ready.entries()) {
      const { sourceRuntimeFrame } = unit.outputs.at(-1)!;
      const admitted = await admitAtomicCrossJAccountInputs(lane.to, unit.outputs.map(output => ({ ...output, sourceRuntimeFrame: sourceRuntimeFrame! })), false);
      together.push(...admitted.inputs);
      if (pick(3) > 0 || index === ready.length - 1) {
        await frame(lane.to, together);
        together = [];
      }
    }
  };
  const isAwake = (env: RuntimeReplica): boolean => {
    const wakes = collectReplicaMempoolWakeInputs(env);
    const { deferred, own } = queues.get(env)!;
    return deferred.length + own.length + wakes.entityInputs.length + wakes.accountInputs.length > 0;
  };
  const settle = async (turns = Infinity): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
      const arrivals = lanes.filter(lane => lane.queue.length > 0).map(lane => () => deliver(lane));
      // Mostly the next input is there before the wake of the last frame runs.
      const moves = arrivals.length > 0 && pick(4) > 0
        ? arrivals
        : [...arrivals, ...[hub.env, user.env].filter(isAwake).map(env => () => frame(env, []))];
      if (moves.length === 0) return;
      await moves[pick(moves.length)]!();
    }
  };
  const say = (rows: readonly (readonly [Party, EntityTx])[]): RoutedEntityInput[] => {
    const inputs = new Map<string, RoutedEntityInput & { entityTxs: EntityTx[] }>();
    for (const [{ id, signer }, tx] of rows) {
      const input = inputs.get(id) ?? { entityId: id, signerId: signer, entityTxs: [] };
      input.entityTxs.push(tx);
      inputs.set(id, input);
    }
    return [...inputs.values()];
  };
  const prepare = ({ id, user: label, from, to, amount }: Order): EntityTx => {
    const [source, target] = [userAt(label, from), userAt(label, to)];
    const [sourceHub, targetHub] = [hubs[from]!, hubs[to]!];
    return { type: 'prepareCrossJurisdictionSwap', data: { route: withCanonicalCrossJurisdictionRouteHash({
      orderId: id,
      sourceSignerId: source.signer,
      sourceHubSignerId: sourceHub.signer,
      targetHubSignerId: targetHub.signer,
      targetSignerId: target.signer,
      source: { jurisdiction: jref(jurisdictions[from]!), entityId: source.id, counterpartyEntityId: sourceHub.id, tokenId: 1, amount },
      target: { jurisdiction: jref(jurisdictions[to]!), entityId: targetHub.id, counterpartyEntityId: target.id, tokenId: 1, amount },
      status: 'intent',
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    }) } };
  };

  await frame(hub.env, say(hubs.map(entity => [entity, { type: 'initOrderbookExt', data: {
    name: 'x', minTradeSize: 0n, referenceTokenId: 1, usdQuoteAuthorityEntityId: entity.id,
    spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  } }])));
  await settle();
  for (const step of steps) {
    const { place = [], cancel = [], credit = [] } = step;
    if (place.length > 0) {
      await frame(user.env, say((['to', 'from'] as const).flatMap(leg =>
        place.map(row => [userAt(row.user, row[leg]), prepare(row)] as const))));
    }
    if (cancel.length + credit.length > 0) {
      await frame(hub.env, say([
        ...orders.filter(({ id }) => cancel.includes(id)).map(({ id, from }) =>
          [hubs[from]!, { type: 'requestCrossJurisdictionClear', data: { orderId: id, cancelRemainder: true } }] as const),
        ...credit.map(([network, label]) =>
          [hubs[network]!, { type: 'extendCredit', data: { counterpartyEntityId: userAt(label, network).id, tokenId: 1, amount: 10n ** 24n } }] as const),
      ]));
    }
    await settle(step === steps.at(-1) ? Infinity : 1 + pick(40));
  }
  await hub.workers.close();
  await user.workers.close();
  await again?.hub.workers.close();
  await again?.user.workers.close();
  return { name, setup, frames };
};

export const executeMeshVector = async () => {
  const cases = [];
  for (const mesh of MESHES) cases.push(await executeMesh(mesh));
  return { schema: 'xln.cross-j-mesh.v1', cases };
};
