import { expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import { applyCertifiedEntityHeadPlan, buildCertifiedEntityHeadPlan } from '../../entity/consensus/certified-head-plan';
import { buildEntityBftVoteBody } from '../../entity/consensus/leader/bft-votes';
import { generateLazyEntityId } from '../../entity/factory';
import { computeCanonicalStateHashFromEnv } from '../../node/storage/canonical-hash';
import { applyRuntimeInput, createEmptyEnv, handleInboundP2PEntityInputs, processRuntime } from '../../runtime';
import { decodeRuntimeEntityInputsEnvelope } from '../../node/network/p2p/auth/entity-input-envelope';
import { deliveryDeferred } from '../../protocol/payments/delivery-result';
import { packTransportValue, unpackTransportValue } from '../../protocol/serialization/binary-codec';
import { signRuntimeEntityInputsEnvelope } from '../../runtime/admit/entity-input-envelope-auth';
import { validateInboundP2PEntityInputsEnvelope } from '../../runtime/delivery/topology/entity-routing';
import { notifyRuntimeStateChanged } from '../../runtime/frame/notifications';
import { assertWireEntityInput, validateDeliverableEntityInput } from '../../runtime/delivery/topology/routing-validation';
import { createRuntimeRoutingApi } from '../../runtime/loop/loop-routing';
import { applyEntityHeightDurabilityBarrier } from '../../runtime/mempool/entity-height-barrier';
import { ENV_REPLAY_MODE_KEY, writeRuntimeMetadata } from '../../runtime/replica/environment';
import type { DeliverableEntityInput, RuntimeInput, RuntimeReplica } from '../../runtime/types';
import { addReplica, installJurisdictions, makeAccount, makeJurisdiction, makeState } from '../helpers/cross-j';

const START = 10_000;
const chain = makeJurisdiction('Source', 1, '11', '12');
const domain = { chainId: chain.chainId!, depositoryAddress: chain.depositoryAddress! };
const routing = createRuntimeRoutingApi({ notifyEnvChange: notifyRuntimeStateChanged });

type Party = Readonly<{ id: string; signer: string; slot: string }>;
const party = (slot: string): Party => {
  const signer = deriveSignerAddressSync('ignored-vote-replay', slot);
  return { id: generateLazyEntityId([signer], 1n).toLowerCase(), signer, slot };
};
const hub = party('hub');
const [b1, b2, c1] = [party('b1'), party('b2'), party('c1')];

/** One Runtime with its own single-signer Entities, each with an Account to every named peer. */
const makeRuntime = (seed: string, owned: readonly Party[], peers: readonly Party[]): RuntimeReplica => {
  const env = createEmptyEnv(seed);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = START;
  installJurisdictions(env, chain);
  for (const replica of env.state.jReplicas.values()) {
    Object.assign(replica, {
      blockNumber: 0n, stateRoot: null, mempool: [], blockDelayMs: 0, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 },
    });
  }
  for (const self of owned) {
    registerSignerKey(env, self.signer, deriveSignerKeySync('ignored-vote-replay', self.slot));
    const state = makeState(self.id, self.signer, chain);
    state.profile = { ...state.profile, name: 'Party' };
    for (const peer of peers) {
      const account = makeAccount(self.id, peer.id, domain);
      account.proofHeader.nextProofNonce = 1;
      state.accounts.set(peer.id, account);
    }
    addReplica(env, state, self.signer);
  }
  applyCertifiedEntityHeadPlan(env, buildCertifiedEntityHeadPlan(env));
  return env;
};

const learnRoutes = (env: RuntimeReplica, runtimeId: string, peers: readonly Party[]): void => {
  const routes = env.infrastructure!.verifiedProfileRoutes ??= new Map();
  for (const peer of peers) {
    routes.set(peer.id, { runtimeId, runtimeSignerId: peer.signer, runtimeEncPubKey: '', lastUpdated: START });
  }
};

const hubState = (env: RuntimeReplica) => env.state.eReplicas.get(`${hub.id}:${hub.signer}`)!.state;

/** An Account proposal of `from` to the Hub. */
const propose = async (
  env: RuntimeReplica, from: Party, runtimeId: string,
): Promise<DeliverableEntityInput> => {
  const { entityOutbox } = await applyRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: [{
      entityId: from.id,
      signerId: from.signer,
      entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: 1, amount: 5n } }],
    }],
  });
  const toHub = entityOutbox.filter(output => output.entityTxs?.some(tx => tx.type === 'accountInput'));
  expect(toHub.map(output => output.entityId)).toEqual([hub.id]);
  return { ...structuredClone(toHub[0]!), signerId: hub.signer, runtimeId };
};

/**
 * A frame of the Hub reads [B1, C1, ...ignored, B2]. C sends the ignored inputs, and the Hub accepts none of them.
 * Recovery must still rebuild the Entity frame that the Hub signed, whatever a stranger put between two inputs of B.
 */
const replayAround = async (ignored: (runtimeId: string) => DeliverableEntityInput[]): Promise<number> => {
  const makeHub = () => makeRuntime('ignored-vote-replay-hub', [hub], [b1, b2, c1]);
  const [live, twin] = [makeHub(), makeHub()];
  const b = makeRuntime('ignored-vote-replay-b', [b1, b2], [hub]);
  const c = makeRuntime('ignored-vote-replay-c', [c1], [hub]);
  for (const env of [live, twin]) {
    learnRoutes(env, b.runtimeId!, [b1, b2]);
    learnRoutes(env, c.runtimeId!, [c1]);
  }
  for (const env of [b, c]) learnRoutes(env, live.runtimeId!, [hub]);

  const receive = (from: RuntimeReplica, entityInputs: DeliverableEntityInput[]) => {
    // The shape checks of the network intake.
    for (const input of entityInputs) assertWireEntityInput(validateDeliverableEntityInput(input), 'IGNORED_INPUT');
    return validateInboundP2PEntityInputsEnvelope(
      live,
      from.runtimeId!,
      signRuntimeEntityInputsEnvelope(from, live.runtimeId!, {
        sourceRuntimeId: from.runtimeId!,
        sourceRuntimeHeight: from.state.height,
        sourceRuntimeTimestamp: from.state.timestamp,
        entityInputs,
      }),
      routing.getRuntimeEntityRoutingDeps(),
    );
  };

  const strangerInputs = ignored(live.runtimeId!);
  const selected: RuntimeInput = {
    runtimeTxs: [],
    entityInputs: [
      ...receive(b, [await propose(b, b1, live.runtimeId!)]),
      ...receive(c, [await propose(c, c1, live.runtimeId!), ...strangerInputs]),
      ...receive(b, [await propose(b, b2, live.runtimeId!)]),
    ],
  };
  expect(selected.entityInputs).toHaveLength(3 + strangerInputs.length);
  // Production selection lets the whole sequence into one frame.
  expect(applyEntityHeightDurabilityBarrier(live, selected, { runtimeTxs: [], entityInputs: [] }, START)).toBe(0);
  writeRuntimeMetadata(twin, ENV_REPLAY_MODE_KEY, true);

  // A refused input may end the frame. The rest then runs in the next one, as in the Runtime loop.
  let frames = 0;
  for (let input: RuntimeInput | null = selected; input; frames += 1) {
    const result = await applyRuntimeInput(live, input);
    expect(result.appliedRuntimeInput.entityInputs.filter(row => row.bftMessage)).toEqual([]);
    twin.infrastructure!.replayEntityContexts = structuredClone(result.entityContexts);
    const replay = await applyRuntimeInput(twin, structuredClone(result.appliedRuntimeInput));
    expect(hubState(twin).prevFrameHash).toBe(hubState(live).prevFrameHash);
    expect(replay.entityOutbox).toEqual(result.entityOutbox);
    expect(computeCanonicalStateHashFromEnv(twin)).toBe(computeCanonicalStateHashFromEnv(live));
    input = result.deferredEntityInputs.length ? { runtimeTxs: [], entityInputs: [...result.deferredEntityInputs] } : null;
  }
  expect([b1, b2, c1].map(peer => hubState(live).accounts.get(peer.id)?.currentHeight)).toEqual([1, 1, 1]);
  return frames;
};

const frameHash = `0x${'ab'.repeat(32)}`;

/** C signs its envelope but not the votes: they name an old height, so the Hub ignores them and the log keeps no row. */
test.each([0, 2])('replay rebuilds the Hub frame around %i ignored votes of a stranger', async voteCount => {
  expect(await replayAround(runtimeId => Array.from({ length: voteCount }, (_, index): DeliverableEntityInput => ({
    entityId: hub.id,
    signerId: hub.signer,
    runtimeId,
    bftMessage: {
      kind: 'vote',
      vote: {
        ...buildEntityBftVoteBody('prepare', hub.id, frameHash, 'genesis', 0, 0, frameHash),
        voterId: c1.signer,
        signature: `0x${String(index).repeat(130)}`,
      },
    },
  })))).toBe(1);
});

/** The Hub refuses this output of C after the merge, for the J vote attached to it, and the frame ends there. */
const refusedOutput = (runtimeId: string, index: number): DeliverableEntityInput => ({
  entityId: hub.id,
  signerId: hub.signer,
  runtimeId,
  entityTxs: [{
    type: 'runtimeOutput',
    data: {
      protocol: 'cross-j',
      sourceEntityId: c1.id,
      sourceSignerId: c1.signer,
      targetEntityId: hub.id,
      entityTxs: [{ type: 'chat', data: { from: c1.signer, message: `refused ${index}` } }],
    },
  }],
  jPrefixAttestations: new Map([[c1.signer, {
    version: 1,
    entityId: c1.id,
    targetEntityHeight: 2,
    parentFrameHash: frameHash,
    validatorId: c1.signer,
    jurisdictionRef: 'stranger',
    baseHeight: 0,
    scannedThroughHeight: 0,
    tipBlockHash: frameHash,
    eventHistoryRoot: frameHash,
    rangeHash: frameHash,
    blocks: [],
    signature: `0x${'11'.repeat(65)}`,
  }]]),
});

/**
 * A Runtime output starts a new merge window. However many a stranger sends in a row, the work of B behind them
 * waits for one frame.
 */
test.each([1, 3])('replay rebuilds the Hub frame around %i refused Runtime outputs of a stranger', async outputCount => {
  expect(await replayAround(runtimeId =>
    Array.from({ length: outputCount }, (_, index) => refusedOutput(runtimeId, index)))).toBe(2);
});

/** A Hub that runs its own frames, and what two peers send to it. */
const makeReceivingHub = (ofB: readonly Party[]) => {
  const live = makeRuntime('ignored-vote-replay-hub', [hub], [...ofB, c1]);
  live.runtimeConfig = { ...live.runtimeConfig, storage: { ...live.runtimeConfig?.storage, enabled: false } };
  live.infrastructure!.directEntityInputsDispatch = () =>
    deliveryDeferred({ outcome: 'deferred', code: 'ROUTE_RECIPIENT_NOT_READY' });
  live.infrastructure!.canDeliverEntityInputs = () => false;
  const b = makeRuntime('ignored-vote-replay-b', ofB, [hub]);
  const c = makeRuntime('ignored-vote-replay-c', [c1], [hub]);
  learnRoutes(live, b.runtimeId!, ofB);
  learnRoutes(live, c.runtimeId!, [c1]);
  learnRoutes(b, live.runtimeId!, [hub]);
  const send = (from: RuntimeReplica, entityInputs: DeliverableEntityInput[], wireBytes?: number): void => {
    const message = packTransportValue({
      sourceRuntimeId: from.runtimeId, sourceRuntimeHeight: 1, sourceRuntimeTimestamp: START, entityInputs,
    });
    handleInboundP2PEntityInputs(
      live, from.runtimeId!, decodeRuntimeEntityInputsEnvelope(unpackTransportValue(message)), undefined,
      { envelopeSourceVerified: true, entityInputsValidated: true, wireBytes: wireBytes ?? message.byteLength },
    );
  };
  return { live, b, c, send, runtimeId: live.runtimeId! };
};

/** The wire keeps an explicit `undefined`, and the intake accepts it. */
test('a deferred input of a stranger with an undefined field does not stop the Runtime', async () => {
  const { live, b, c, send, runtimeId } = makeReceivingHub([b1]);
  send(b, [await propose(b, b1, runtimeId)]);
  send(c, [
    refusedOutput(runtimeId, 0),
    { entityId: hub.id, signerId: hub.signer, runtimeId, entityTxs: [], proposedFrame: undefined } as never,
  ]);
  await processRuntime(live);
  expect(live.runtimeMempool.entityInputs).toHaveLength(1);
  expect(live.infrastructure!.peerInputBytes).toBeGreaterThan(100);
  await processRuntime(live);
  expect(live.runtimeMempool.entityInputs).toHaveLength(0);
  expect(live.infrastructure!.peerInputBytes).toBe(0);
});

/** To measure every waiting input again after each frame would cost more than the frame. */
test('inputs that a frame copies, merges and defers keep the size they came with', async () => {
  const b3 = party('b3');
  const { live, b, c, send, runtimeId } = makeReceivingHub([b1, b2, b3]);
  send(b, [await propose(b, b1, runtimeId)]);
  send(c, [refusedOutput(runtimeId, 0), refusedOutput(runtimeId, 1), refusedOutput(runtimeId, 2)], 3_000_000);
  send(b, [await propose(b, b2, runtimeId), await propose(b, b3, runtimeId)], 8_000_000);
  await processRuntime(live);
  // The two proposals of B became one input. A refused output with work in front of it ends the frame.
  expect(live.runtimeMempool.entityInputs).toHaveLength(3);
  expect(live.infrastructure!.peerInputBytes).toBe(10_000_000);
  while (live.runtimeMempool.entityInputs.length > 0) await processRuntime(live);
  expect(live.infrastructure!.peerInputBytes).toBe(0);
  expect([b1, b2, b3].map(peer => hubState(live).accounts.get(peer.id)?.currentHeight)).toEqual([1, 1, 1]);
});
