import { strict as assert } from 'node:assert';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { getBytes, keccak256, toUtf8Bytes, Wallet, type HDNodeWallet } from 'ethers';
import { getSignerPrivateKeyIfAvailable, registerSignerKey } from '../../../core/account/crypto';
import { createTestJReplica } from '../../../core/__tests__/helpers/j-replica';
import { accountAuthorityExecutionLedger } from '../../../core/entity/consensus/account/execution-stage';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import { createDirectRuntimeWsRoute } from '../../../core/network/p2p/direct-runtime-bun';
import { RuntimeP2P } from '../../../core/network/p2p/p2p';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { createTestEntityImportRuntimeTx } from '../../../core/qa/entity-creation-fixture';
import {
  closeInfraDb, closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, loadEnvFromStorageByReplay,
  processRuntime, readPersistedFrameJournal, replayRecoveryFrameJournals,
} from '../../../core/runtime';
import { beginRuntimeParityEvidence, discardRuntimeParityEvidence, finishRuntimeParityEvidence } from '../../../core/runtime/observability/parity-evidence';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { tsAccountWorkerPoolSize } from '../../../core/runtime/workers/account/coordinator/pool';
import type { AccountInput } from '../../../core/types/account';
import { entityOf, makeVector, wrapHanko } from '../signature-prototype/vectors';

type Side = { env: RuntimeReplica; entityId: string; signerId: string };
type SignatureInput = Extract<AccountInput, { kind: 'ack_frame' | 'ack' }>;
type Identity = Pick<Side, 'entityId' | 'signerId'>;
type Profile = NonNullable<ReturnType<RuntimeReplica['gossip']['getProfile']>>;
type Replay = { host: Identity; hostSeed: string; peer: Identity; profile: Profile; height: number; inputHash: string };

async function newSide(adapter: JAdapter, wallet: HDNodeWallet, storage: boolean): Promise<Side> {
  const seed = wallet.mnemonic!.phrase;
  const env = createEmptyEnv(seed);
  const signerId = wallet.address.toLowerCase();
  const entityId = entityOf(signerId);
  registerSignerKey(env, signerId, getBytes(wallet.privateKey));
  env.runtimeId = signerId;
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1_000;
  env.runtimeConfig.storage = { ...env.runtimeConfig.storage, enabled: storage,
    snapshotPeriodFrames: 100, materializePeriodFrames: 100 };
  const jurisdiction = { name: 'Anvil', address: 'browservm://account-wal', chainId: adapter.chainId,
    depositoryAddress: adapter.addresses.depository, entityProviderAddress: adapter.addresses.entityProvider,
    accountDisputeFloorSeconds: 10 };
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({ name: jurisdiction.name,
    chainId: jurisdiction.chainId, contracts: adapter.addresses }));
  enqueueRuntimeInput(env, { runtimeTxs: [createTestEntityImportRuntimeTx(env, { entityId, signerId,
    data: { isProposer: true, config: { mode: 'proposer-based', threshold: 1n, validators: [signerId],
      shares: { [signerId]: 1n }, jurisdiction } } })], entityInputs: [] });
  await processRuntime(env);
  await processRuntime(env, [{ entityId, signerId, entityTxs: [{ type: 'chatMessage',
    data: { message: 'Certify the local probe profile', timestamp: env.state.timestamp } }] }]);
  retainDisconnectedOutbox(env);
  return { env, entityId, signerId };
}

function retainDisconnectedOutbox(env: RuntimeReplica) {
  assert(env.runtimeId && env.runtimeSeed && env.infrastructure);
  const route = createDirectRuntimeWsRoute({ runtimeId: env.runtimeId, runtimeSeed: env.runtimeSeed,
    onEntityInputs: () => { throw Error('Unexpected transport delivery'); } });
  env.infrastructure.directEntityInputsDispatch = route.sendEntityInputsDelivery;
}

const profileOf = (peer: Side) => {
  const profile = peer.env.gossip.getProfile(peer.entityId);
  assert(profile);
  return profile;
};

async function admitPeer(env: RuntimeReplica, profile: Profile) {
  assert(env.runtimeId);
  const discovery = new RuntimeP2P({ env, runtimeId: env.runtimeId, relayUrls: [],
    onEntityInputs: () => { throw Error('Unexpected transport delivery'); }, onGossipProfiles: () => {} });
  try { await discovery.admitSharedProfiles([profile]); }
  finally { discovery.close(); }
}

const deliver = (side: Side, input: AccountInput) => processRuntime(side.env, [{
  entityId: side.entityId, signerId: side.signerId, entityTxs: [{ type: 'accountInput', data: input }],
}]);

async function open(side: Side, peer: Side) {
  await processRuntime(side.env, [{ entityId: side.entityId, signerId: side.signerId, entityTxs: [{
    type: 'openAccount', data: { targetEntityId: peer.entityId, tokenId: 1, creditAmount: 100n,
      disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 } },
  }] }]);
  return waitForOutbound(side, peer, 'ack_frame');
}

function outbound<Kind extends SignatureInput['kind']>(env: RuntimeReplica, peer: Identity, kind: Kind) {
  return (env.pendingNetworkOutputs ?? []).filter(output => output.entityId === peer.entityId)
    .flatMap(output => output.entityTxs ?? [])
    .flatMap(tx => tx.type === 'accountInput' && tx.data.kind === kind ? [tx.data as Extract<SignatureInput, { kind: Kind }>] : []);
}

async function waitForOutbound<Kind extends SignatureInput['kind']>(side: Side, peer: Identity, kind: Kind) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [input] = outbound(side.env, peer, kind);
    if (input) return input;
    await processRuntime(side.env);
  }
  throw Error(`Missing ${kind} in the committed Account outbox`);
}

function vectorFor(input: SignatureInput, id: string) {
  const { chainId, depositoryAddress } = input.domain;
  const { height, frameHash } = input.kind === 'ack' ? input.ack : {
    height: input.proposal.frame.height, frameHash: input.proposal.frame.stateHash,
  };
  return makeVector(id, `Sign WAL ${id} certificate`, 'AccountFrameCertificate', {
    name: 'XLN', version: '1', chainId, verifyingContract: depositoryAddress,
  }, [
    { name: 'entityId', type: 'bytes32' }, { name: 'counterpartyEntityId', type: 'bytes32' },
    { name: 'height', type: 'uint256' }, { name: 'frameHash', type: 'bytes32' },
  ], { entityId: input.fromEntityId, counterpartyEntityId: input.toEntityId, height, frameHash });
}

function attachSignature(input: SignatureInput, signature: string): SignatureInput {
  const frameHanko = wrapHanko(input.fromEntityId as `0x${string}`, signature);
  return input.kind === 'ack'
    ? { ...input, ack: { ...input.ack, frameHanko } }
    : { ...input, proposal: { ...input.proposal, frameHanko } };
}

const close = async (env: RuntimeReplica) => {
  await closeRuntimeDb(env);
  await closeInfraDb(env);
};

const storedAccount = (env: RuntimeReplica, side: Identity, peer: Identity) => {
  const account = env.state.eReplicas.get(`${side.entityId}:${side.signerId}`)?.state.accounts.get(peer.entityId);
  assert.equal(account?.currentHeight, 1);
  return { frameHash: account.currentFrame.stateHash, proof: account.counterpartyFrameHanko };
};

const digest = (value: unknown) => keccak256(toUtf8Bytes(safeStringify(value)));
const proofOf = (input: SignatureInput) => input.kind === 'ack' ? input.ack.frameHanko : input.proposal.frameHanko;
const identity = ({ entityId, signerId }: Side) => ({ entityId, signerId });

function committedReplay(side: Side, peer: Side, input: SignatureInput): Replay {
  const { env } = side;
  const height = env.state.height;
  assert.equal(storedAccount(env, side, peer).proof, proofOf(input));
  assert(env.runtimeSeed);
  return { host: identity(side), hostSeed: env.runtimeSeed, peer: identity(peer), profile: profileOf(peer), height, inputHash: digest(input) };
}

async function replayInput(env: RuntimeReplica, height: number, hash: string) {
  const frame = await readPersistedFrameJournal(env, height);
  assert(frame && !frame.materializedState);
  const [input] = frame.runtimeInput.entityInputs.flatMap(entity => entity.entityTxs ?? []).flatMap(tx =>
    tx.type === 'accountInput' && (tx.data.kind === 'ack' || tx.data.kind === 'ack_frame') ? [tx.data] : []);
  assert(input && digest(input) === hash, 'WAL AccountInput differs from the accepted MetaMask input');
  return { frame, input };
}

async function retry(env: RuntimeReplica, host: Identity, peer: Identity, input: SignatureInput, profile: Profile) {
  const expected = storedAccount(env, host, peer);
  const ackOutbox = outbound(env, peer, 'ack');
  const originalAck = ackOutbox.at(-1);
  if (input.kind === 'ack_frame') assert(originalAck);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  retainDisconnectedOutbox(env);
  await admitPeer(env, profile);
  await deliver({ ...host, env }, input);
  assert.deepEqual(storedAccount(env, host, peer), expected);
  if (originalAck) assert.deepEqual(outbound(env, peer, 'ack'), [...ackOutbox, originalAck]);
}

async function replayFrameDigests(record: Replay, checkpoint: number) {
  const prefix = await loadEnvFromStorageByReplay(record.host.signerId, record.hostSeed, checkpoint, { readOnly: true });
  assert(prefix && prefix.env.state.height === checkpoint);
  const { env } = prefix;
  const digests = [];
  try {
    for (let height = checkpoint + 1; height <= record.height; height++) {
      const frame = await readPersistedFrameJournal(env, height);
      assert(frame);
      beginRuntimeParityEvidence(env);
      await replayRecoveryFrameJournals(env, [frame], { verify: true });
      const observed = finishRuntimeParityEvidence(env);
      const entities = observed.entityFrames.map(entity => ({
        frameHash: entity.link.frame.hash, stateRoot: entity.link.frame.stateRoot,
        accountsRoot: entity.accountsRoot, accounts: entity.accountDigests,
      }));
      digests.push({ height, state: frame.postStateHash, entities: digest(entities),
        events: digest(observed.entityFrameEvents), effects: digest(observed.entityEffectLogs), outbox: frame.runtimeOutputsDigest });
    }
    return digests;
  } finally { discardRuntimeParityEvidence(env); await close(env); }
}

async function verifyReplay(record: Replay) {
  const { host, hostSeed, peer, height, inputHash: hash, profile } = record;
  const restored = await loadEnvFromStorageByReplay(host.signerId, hostSeed);
  assert(restored && restored.checkpointHeight < height);
  const checkpoint = restored.checkpointHeight;
  let head;
  try {
    const { env } = restored;
    assert.equal(env.state.height, height);
    assert(!getSignerPrivateKeyIfAvailable(env, peer.signerId));
    const { frame, input } = await replayInput(env, height, hash);
    const recovered = storedAccount(env, host, peer);
    assert.equal(recovered.proof, proofOf(input));
    await retry(env, host, peer, input, profile);
    head = { checkpoint, height, frameHash: recovered.frameHash, inputHash: hash,
      postStateHash: frame.postStateHash, outboxDigest: frame.runtimeOutputsDigest };
  } finally { await close(restored.env); }
  return { ...head, replayedFrames: await replayFrameDigests(record, checkpoint) };
}

const replayPrefix = 'ACCOUNT_WAL_REPLAY ';

async function replayCopy(root: string, records: Replay[], workers: 1 | 4) {
  const copy = join(root, `w${workers}`);
  await cp(join(root, 'original'), copy, { recursive: true, errorOnExist: true, force: false });
  const child = Bun.spawn([process.execPath, import.meta.path], {
    stdin: new Blob([safeStringify(records)]), stderr: 'inherit', stdout: 'pipe',
    env: { PATH: process.env['PATH'], TMPDIR: process.env['TMPDIR'], XLN_DB_PATH: copy, XLN_TS_ACCOUNT_WORKERS: String(workers) },
  });
  const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(status, 0, output);
  const result = output.split('\n').find(line => line.startsWith(replayPrefix));
  assert(result);
  const { workerCount, frames, operations } = JSON.parse(result.slice(replayPrefix.length));
  assert.equal(workerCount, workers);
  assert(operations.authoritativeOperations > 0);
  assert.equal(operations.typescriptApplyAccountInput, 0);
  assert.equal(operations.typescriptProposeAccountFrame, 0);
  return { frames, operations };
}

export async function prepareAccountWal(adapter: JAdapter, payer: HDNodeWallet, root: string) {
  const external = await newSide(adapter, payer, false);
  const proposalHost = await newSide(adapter, Wallet.createRandom(), true);
  const ackHost = await newSide(adapter, Wallet.createRandom(), true);
  await admitPeer(external.env, profileOf(proposalHost));
  await admitPeer(external.env, profileOf(ackHost));
  await admitPeer(proposalHost.env, profileOf(external));
  await admitPeer(ackHost.env, profileOf(external));
  const proposal = await open(external, proposalHost);
  await deliver(external, await open(ackHost, external));
  const ack = await waitForOutbound(external, ackHost, 'ack');
  await close(external.env);
  const vectors = [vectorFor(proposal, 'proposal'), vectorFor(ack, 'ack')] as const;
  return { vectors, finish: async (signatures: [string, string]) => {
    let records: Replay[];
    try {
      const inputs = [attachSignature(proposal, signatures[0]), attachSignature(ack, signatures[1])] as const;
      await deliver(proposalHost, inputs[0]);
      await deliver(ackHost, inputs[1]);
      records = [committedReplay(proposalHost, external, inputs[0]), committedReplay(ackHost, external, inputs[1])];
    } finally { await close(proposalHost.env); await close(ackHost.env); }
    const w1 = await replayCopy(root, records, 1);
    const w4 = await replayCopy(root, records, 4);
    assert.deepEqual(w4.frames, w1.frames);
    return { proposal: w1.frames[0], ack: w1.frames[1], workers: [1, 4], authority: [w1.operations, w4.operations] };
  } };
}

if (import.meta.main) {
  const records = safeParse(await Bun.stdin.text()) as Replay[];
  const frames = [];
  for (const record of records) frames.push(await verifyReplay(record));
  console.log(replayPrefix + JSON.stringify({ workerCount: tsAccountWorkerPoolSize(), frames, operations: accountAuthorityExecutionLedger() }));
}
