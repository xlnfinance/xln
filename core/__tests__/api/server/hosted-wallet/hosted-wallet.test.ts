import { describe, expect, test } from 'bun:test';
import { getBytes, hexlify, Signature, TypedDataEncoder, Wallet } from 'ethers';
import { createHostedWalletApi } from '../../../../api/server/hosted-wallet';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { applyEntityInput } from '../../../../entity/consensus';
import {
  resolveAccountAuthorityEntityStageOptions,
  runAccountAuthorityEntityStage,
} from '../../../../entity/consensus/account/execution-stage';
import { generateLazyEntityId } from '../../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import type { EntityFrame, EntityReplica, EntityState } from '../../../../entity/types';
import { encodeSingleSignerEntityHankos } from '../../../../hanko/signing';
import { deserializeTaggedJson, safeStringify } from '../../../../protocol/serialization';
import { provisionTestEntityEncryptionKey } from '../../../../qa/entity-creation-fixture';
import { closeInfraDb, closeRuntimeDb, createEmptyEnv, getPersistedLatestHeight, handleInboundP2PEntityInput, handleInboundP2PEntityInputs, saveEnvToDB } from '../../../../runtime';
import { signRuntimeEntityInputsEnvelope } from '../../../../runtime/admit/entity-input-envelope-auth';
import { ensureRuntimeInfrastructure } from '../../../../runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../../runtime/envelope/p2p-lifecycle';
import { createRuntimeFrameTransaction, publishRuntimeFrameTransaction } from '../../../../runtime/frame/transaction';
import { hostedAccountAckDisposition } from '../../../../runtime/mempool/hosted-account-ack';
import { transitionRuntimeLifecycle } from '../../../../runtime/replica/lifecycle';
import { installTsAccountWorkerAuthority } from '../../../../runtime/workers/account/provider';
import { makeAccount } from '../../../helpers/cross-j';
import { createTestJReplica } from '../../../helpers/j-replica';

const origin = 'https://wallet.xln.test';
const root = '/api/hosted-wallet';
const address = (pair: string) => `0x${pair.repeat(20)}`;
const jurisdiction = {
  address: 'browservm://test', name: 'Local', chainId: 31_337,
  depositoryAddress: address('a1'), entityProviderAddress: address('a2'),
};

const replicaFor = (wallet: Wallet, isHub: boolean, weight: bigint, stack = jurisdiction): EntityReplica => {
  const signerId = wallet.address.toLowerCase();
  const entityId = generateLazyEntityId([{ name: signerId, weight }], weight).toLowerCase();
  const state: EntityState = {
    entityId,
    height: 0, timestamp: 0, nonces: new Map(), proposals: new Map(),
    config: { mode: 'proposer-based', threshold: weight, validators: [signerId], shares: { [signerId]: weight }, jurisdiction: stack },
    reserves: new Map(), lastFinalizedJHeight: 0,
    accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
    profile: { name: '', isHub, avatar: '', bio: '', website: '' },
    paybook: { entries: new Map(), feesEarned: 0n },
  };
  return { entityId, signerId, isProposer: true, mempool: [], state };
};

const setup = () => {
  const wallet = new Wallet(`0x${'01'.repeat(32)}`);
  const peer = new Wallet(`0x${'02'.repeat(32)}`);
  const env = createEmptyEnv(`wallet-http-test-technical-runtime-seed-${crypto.randomUUID()}`);
  transitionRuntimeLifecycle(ensureRuntimeInfrastructure(env), 'running');
  const replica = replicaFor(wallet, false, 1n);
  const hub = replicaFor(peer, true, 1n);
  for (const entity of [replica, hub]) {
    entity.state.entityEncryptionPublicKey = provisionTestEntityEncryptionKey(env, entity.entityId).publicKey;
    env.state.eReplicas.set(`${entity.entityId}:${entity.signerId}`, entity);
  }
  env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
    name: jurisdiction.name, chainId: jurisdiction.chainId,
    contracts: {
      depository: jurisdiction.depositoryAddress, entityProvider: jurisdiction.entityProviderAddress,
      account: address('a3'), deltaTransformer: address('a4'),
    },
  }));
  const handle = createHostedWalletApi({ origin, walletAddress: wallet.address, runId: 'original-funded-run' });
  const call = async (path: string, body?: unknown, cookie?: string, requestOrigin = origin): Promise<Response> => {
    const url = `${root}/${path}`;
    const response = await handle(new Request(origin + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin: requestOrigin, ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: safeStringify(body) }),
    }), url, env);
    if (!response) throw new Error('HOSTED_WALLET_ROUTE_MISSING');
    return response;
  };

  const challenge = async () => {
    const response = await call('challenge', { chainId: jurisdiction.chainId });
    expect(response.status).toBe(200);
    const result = await response.json() as { nonce: string; message: string };
    return { ...result, signature: await wallet.signMessage(result.message) };
  };
  const login = async (proof: { nonce: string; signature: string }) => {
    const response = await call('login', { nonce: proof.nonce, signature: proof.signature });
    expect(response.status).toBe(200);
    const header = response.headers.get('set-cookie') ?? '';
    expect(header).toContain('HttpOnly; SameSite=Strict;');
    expect(header).toContain('; Secure');
    const cookie = (header.split(';'))[0] ?? '';
    expect(cookie.startsWith('__Host-xln-wallet=')).toBe(true);
    return cookie;
  };
  return { wallet, peer, replica, hub, env, challenge, login, call };
};

describe('hosted wallet command boundary', () => {
  test('retains the LEFT Account proposal after the hosted RIGHT commits a competing candidate', () => {
    const { env, replica, hub } = setup();
    const [left, right] = replica.entityId < hub.entityId ? [replica, hub] : [hub, replica];
    ensureRuntimeInfrastructure(env).hostedWalletSignerId = right.signerId;
    const account = makeAccount(right.entityId, left.entityId, jurisdiction);
    const accounts = PersistentEntityAccountMap.empty(right.entityId, computeEntityAccountValueHash);
    const pendingFrame = { ...account.currentFrame, height: 1, stateHash: `0x${'01'.repeat(32)}` };
    right.state.accounts = accounts.updated(left.entityId, account);
    const incoming = {
      entityId: right.entityId, signerId: right.signerId, from: left.signerId,
      entityTxs: [{ type: 'accountInput' as const, data: {
        kind: 'ack_frame' as const, fromEntityId: left.entityId, toEntityId: right.entityId,
        domain: account.state.domain, disputeConfig: account.state.disputeConfig,
        proposal: { frame: { ...pendingFrame, stateHash: `0x${'02'.repeat(32)}` } },
      } }],
    };
    expect(hostedAccountAckDisposition(env, incoming)).toBe('pending');
    env.runtimeMempool.entityInputs.push(incoming);
    const transaction = createRuntimeFrameTransaction(env);
    right.state.accounts = accounts.updated(left.entityId, { ...account, pendingFrame });
    publishRuntimeFrameTransaction(transaction);
    expect(env.runtimeMempool.entityInputs).toEqual([incoming]);
  });

  test('admits a next Account proposal carrying the exact committed peer ACK', () => {
    const { env, replica, hub } = setup();
    ensureRuntimeInfrastructure(env).hostedWalletSignerId = replica.signerId;
    const account = makeAccount(replica.entityId, hub.entityId, jurisdiction);
    const parent = { ...account.currentFrame, height: 1, stateHash: `0x${'01'.repeat(32)}` };
    const partnerProof = '0x01';
    replica.state.accounts = PersistentEntityAccountMap.empty(replica.entityId, computeEntityAccountValueHash)
      .updated(hub.entityId, { ...account, currentHeight: 1, currentFrame: parent, counterpartyFrameHanko: partnerProof });
    const input = (frameHanko: string) => ({
      entityId: replica.entityId, signerId: replica.signerId, from: hub.signerId,
      entityTxs: [{ type: 'accountInput' as const, data: {
        kind: 'ack_frame' as const, fromEntityId: hub.entityId, toEntityId: replica.entityId,
        domain: account.state.domain, disputeConfig: account.state.disputeConfig,
        ack: { height: parent.height, frameHash: parent.stateHash, frameHanko },
        proposal: { frame: { ...parent, height: 2, prevFrameHash: parent.stateHash, stateHash: `0x${'02'.repeat(32)}` } },
      } }],
    });
    expect(hostedAccountAckDisposition(env, input(partnerProof))).toBe('pending');
    expect(hostedAccountAckDisposition(env, input('0x02'))).toBeUndefined();
  });

  test('admits a coalesced peer ACK and follow-up proposal as two ordered hosted signing requests', () => {
    const { env, replica, hub } = setup();
    const sender = createEmptyEnv('hosted-coalesced-account-input-source');
    const localRuntimeId = env.runtimeId!;
    const sourceRuntimeId = sender.runtimeId!;
    ensureRuntimeInfrastructure(env).hostedWalletSignerId = replica.signerId;
    const account = makeAccount(replica.entityId, hub.entityId, jurisdiction);
    const pending = { ...account.currentFrame, height: 1, stateHash: `0x${'01'.repeat(32)}` };
    replica.state.accounts = replica.state.accounts.updated(hub.entityId, { ...account, pendingFrame: pending });
    const common = { fromEntityId: hub.entityId, toEntityId: replica.entityId, domain: account.state.domain,
      disputeConfig: account.state.disputeConfig, watchSeed: account.state.watchSeed };
    const ack = { height: pending.height, frameHash: pending.stateHash, frameHanko: '0x01' };
    const first = { type: 'accountInput' as const, data: { ...common, kind: 'ack' as const, ack } };
    const second = { type: 'accountInput' as const, data: { ...common, kind: 'ack_frame' as const, ack, proposal: {
      frame: { ...pending, height: 2, prevFrameHash: pending.stateHash, stateHash: `0x${'02'.repeat(32)}` }, frameHanko: '0x02',
    } } };
    const routed = { entityId: replica.entityId, signerId: replica.signerId, runtimeId: localRuntimeId,
      entityTxs: [first, second] };
    const body = { sourceRuntimeId, sourceRuntimeHeight: 55, sourceRuntimeTimestamp: 6_000, entityInputs: [routed] };
    const envelope = signRuntimeEntityInputsEnvelope(sender, localRuntimeId, body);
    expect(() => handleInboundP2PEntityInputs(env, sourceRuntimeId, { ...envelope,
      entityInputs: [{ ...routed, entityTxs: [second, first] }],
    })).toThrow('INBOUND_ENTITY_INPUTS_SOURCE_SIGNATURE_INVALID');
    const wrongWatchSeed = { ...second, data: { ...second.data, watchSeed: `0x${'ab'.repeat(32)}` } };
    const wrongEnvelope = signRuntimeEntityInputsEnvelope(sender, localRuntimeId, { ...body,
      entityInputs: [{ ...routed, entityTxs: [first, wrongWatchSeed] }],
    });
    expect(() => handleInboundP2PEntityInputs(env, sourceRuntimeId, wrongEnvelope)).toThrow('INBOUND_ENTITY_SIGNER_MISMATCH');
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    expect(handleInboundP2PEntityInputs(env, sourceRuntimeId, envelope).kind).toBe('queued');
    expect(env.runtimeMempool.entityInputs.map(input => input.entityTxs)).toEqual([[first], [second]]);
    expect(env.runtimeMempool.entityInputs.map(input => ({ from: input.from, frame: input.sourceRuntimeFrame })))
      .toEqual([0, 1].map(() => ({ from: sourceRuntimeId, frame: { height: 55, timestamp: 6_000 } })));
    const transaction = createRuntimeFrameTransaction(env);
    expect(transaction.frameMempool.entityInputs).toHaveLength(0);
    const parent = { ...account, pendingFrame: undefined, currentHeight: pending.height, currentFrame: pending,
      counterpartyFrameHanko: ack.frameHanko };
    replica.state.accounts = replica.state.accounts.updated(hub.entityId, parent);
    publishRuntimeFrameTransaction(transaction);
    expect(env.runtimeMempool.entityInputs.map(input => input.entityTxs)).toEqual([[second]]);
  });

  test('binds a one-time ERC-4361 proof to the configured wallet, origin, chain and Runtime', async () => {
    const { env, wallet, peer, call, challenge, login } = setup();
    expect((await call('session')).status).toBe(401);
    expect((await call('challenge', { chainId: jurisdiction.chainId }, undefined, 'https://other.xln.test')).status).toBe(403);
    expect((await call('challenge', { chainId: 1 })).status).toBe(403);
    const proof = await challenge();
    expect(proof.message).toContain(`${origin} wants you to sign in with your Ethereum account:\n${wallet.address}`);
    expect(proof.message).toContain('\nRequest ID: original-funded-run');
    expect((await call('login', { nonce: proof.nonce, signature: await peer.signMessage(proof.message) })).status).toBe(401);
    const cookie = await login(proof);
    expect((await call('login', { nonce: proof.nonce, signature: proof.signature })).status).toBe(401);
    const resumed = await call('session', undefined, cookie);
    expect(await resumed.json()).toMatchObject({ runtimeId: env.runtimeId, runId: 'original-funded-run', walletAddress: wallet.address.toLowerCase() });
    env.runtimeId = address('c1');
    expect((await call('session', undefined, cookie)).status).toBe(401);
  });

  test('previews openAccount without mutation and rejects a substituted peer ACK proof', async () => {
    const { wallet, peer, replica, hub, env, challenge, login, call } = setup();
    const cookie = await login(await challenge());
    const otherCookie = await login(await challenge());
    const intent = { entityId: replica.entityId, targetEntityId: hub.entityId, tokenId: 1, creditAmount: '100' };
    expect((await call('command/prepare', { ...intent, entityId: hub.entityId }, cookie)).status).toBe(403);
    const prepared = await call('command/prepare', intent, cookie);
    expect(prepared.status).toBe(200);
    const { digest, typedData } = deserializeTaggedJson(await prepared.text()) as {
      digest: string;
      typedData: { domain: { name: string; version: string }; types: Record<string, Array<{ name: string; type: string }>>; message: Record<string, unknown> };
    };
    const { EIP712Domain: _domain, ...types } = typedData.types;
    const signature = await wallet.signTypedData(typedData.domain, types, typedData.message);
    const input = { ...intent, digest, signature };
    expect((await call('command/verify', input, otherCookie)).status).toBe(409);
    expect((await call('command/verify', { ...input, creditAmount: '101' }, cookie)).status).toBe(409);
    const wrongSignature = await peer.signTypedData(typedData.domain, types, typedData.message);
    expect((await call('command/verify', { ...input, signature: wrongSignature }, cookie)).status).toBe(403);
    const verified = await call('command/verify', input, cookie);
    const result = await verified.text();
    expect(verified.status === 200 ? verified.status : result).toBe(200);
    const preview = deserializeTaggedJson(result) as {
      frame: EntityFrame;
      manifest: { hash: string; type: string; context: string; typedData: (typeof typedData & { primaryType: string }) | null }[];
    };
    expect(preview).toMatchObject({
      digest, status: 'awaitingFrameSignatures',
      command: { type: 'entityCommand', data: { authorSigner: wallet.address.toLowerCase(), nonce: 1n } },
      frame: { height: 1 },
    });
    expect(preview.manifest.map(({ typedData, ...entry }) => entry)).toEqual(preview.frame.hashesToSign);
    expect(preview.manifest[0]?.typedData?.message['frameHash']).toBe(preview.frame.hash);
    expect(preview.manifest.find(entry => entry.type === 'profile')?.typedData?.message['entityId']).toBe(intent.entityId);
    expect(preview.manifest.flatMap(entry => entry.typedData ? [entry.typedData.primaryType] : []).sort()).toEqual([
      'AccountDisputeProof', 'AccountFrameCertificate', 'EntityFrameCertificate', 'EntityProfileCertificate',
    ]);
    for (const { hash, typedData: payload } of preview.manifest) {
      if (!payload) continue;
      const { EIP712Domain: _domain, ...payloadTypes } = payload.types;
      expect(TypedDataEncoder.hash(payload.domain, payloadTypes, payload.message)).toBe(hash);
    }
    expect(await (await call('command/verify', input, cookie)).text()).toBe(result);
    expect(replica.state.accounts.has(hub.entityId)).toBe(false);
    expect(env.state.height).toBe(0);
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    const signatures = await Promise.all(preview.manifest.map(async ({ typedData: payload }) => {
      if (!payload) throw new Error('HOSTED_TYPED_DATA_MISSING');
      const { EIP712Domain: _domain, ...payloadTypes } = payload.types;
      return wallet.signTypedData(payload.domain, payloadTypes, payload.message);
    }));
    const submission = { entityId: replica.entityId, digest, frameHash: preview.frame.hash, signatures };
    setRuntimeDeliveryReady(env, false);
    for (const [path, body] of [
      ['command/prepare', intent], ['command/verify', input], ['command/commit', submission],
    ] as const) {
      const fenced = await call(path, body, cookie);
      expect(fenced.status).toBe(503);
      expect(await fenced.json()).toEqual({ error: 'RUNTIME_COMMAND_NOT_READY:j-catchup' });
    }
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    setRuntimeDeliveryReady(env, true);
    expect((await call('command/commit', submission, otherCookie)).status).toBe(409);
    expect((await call('command/commit', { ...submission, signatures: signatures.slice(1) }, cookie)).status).toBe(400);
    expect((await call('command/commit', { ...submission, signatures: [...signatures].reverse() }, cookie)).status).toBe(403);
    const noRoute = await call('command/commit', submission, cookie);
    expect(noRoute.status).toBe(409);
    expect(await noRoute.json()).toEqual({ error: 'HOSTED_COUNTERPARTY_ROUTE_UNAVAILABLE' });
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    const rawSignatures = signatures.map(value => {
      const signature = Signature.from(value);
      const bytes = getBytes(signature.serialized);
      bytes[64] = signature.yParity;
      return hexlify(bytes);
    });
    const proposedFrame = {
      ...preview.frame,
      collectedSigs: new Map([[replica.signerId, rawSignatures]]),
      hankos: encodeSingleSignerEntityHankos(env, replica.entityId, replica.signerId, rawSignatures.slice(0, 1), replica.state),
    };
    const laterRuntime = { ...env, state: { ...env.state, timestamp: 12_000 } };
    installTsAccountWorkerAuthority(laterRuntime);
    const stage = resolveAccountAuthorityEntityStageOptions(laterRuntime, {
      ownerEntityId: replica.entityId, ownerSignerId: replica.signerId,
      occurrence: { kind: 'runtime-input', inputIndex: 0 }, deferProposal: false,
    });
    if (!stage) throw new Error('ACCOUNT_WORKER_NOT_INSTALLED');
    const applied = await runAccountAuthorityEntityStage(laterRuntime, stage, () =>
      applyEntityInput(laterRuntime, replica, { entityId: replica.entityId, signerId: replica.signerId, proposedFrame }),
    );
    expect(applied.outcome).toEqual({ kind: 'committed' });
    const pending = applied.newState.accounts.get(hub.entityId)?.pendingAccountInput;
    if (!pending?.watchSeed || !pending.proposal.frameHanko) throw new Error('ACCOUNT_PROPOSAL_NOT_COMMITTED');
    expect(pending.proposal.frame.height).toBe(1);
    env.state.eReplicas.set(`${replica.entityId}:${replica.signerId}`, applied.workingReplica);
    ensureRuntimeInfrastructure(env).hostedWalletSignerId = replica.signerId;

    // The local proposal Hanko signs the same frame but cannot acknowledge it on the peer's behalf.
    const ack = { kind: 'ack' as const, toEntityId: replica.entityId, fromEntityId: hub.entityId, domain: pending.domain,
      disputeConfig: pending.disputeConfig, watchSeed: pending.watchSeed, ack: {
        height: 1, frameHash: pending.proposal.frame.stateHash, frameHanko: pending.proposal.frameHanko,
        ...(pending.proposal.disputeHanko ? { disputeHanko: pending.proposal.disputeHanko } : {}),
      } };
    const routed = { entityId: replica.entityId, signerId: replica.signerId, runtimeId: env.runtimeId!,
      entityTxs: [{ type: 'accountInput' as const, data: ack }] };
    expect(handleInboundP2PEntityInput(env, peer.address.toLowerCase(), routed)).toEqual({ kind: 'queued' });
    const transaction = createRuntimeFrameTransaction(env);
    expect(transaction.frameMempool.entityInputs).toHaveLength(0);
    publishRuntimeFrameTransaction(transaction);
    expect(env.runtimeMempool.entityInputs).toHaveLength(1);
    const rejected = await call('ack/prepare', { entityId: replica.entityId, targetEntityId: hub.entityId }, cookie);
    expect(await rejected.json()).toEqual({ error: 'HOSTED_ACK_NOT_READY' });
    expect(env.runtimeMempool.entityInputs).toHaveLength(0);
    expect(env.state.eReplicas.get(`${replica.entityId}:${replica.signerId}`)?.state.accounts.get(hub.entityId)?.currentHeight).toBe(0);

    // Persist the admitted proposal, then use a grant that has no prepared frame.
    const replicaKey = `${replica.entityId}:${replica.signerId}`;
    const entityContext = applied.entityContext;
    if (!entityContext) throw new Error('ACCOUNT_PROPOSAL_CONTEXT_NOT_COMMITTED');
    env.state.height = 1;
    env.state.timestamp = laterRuntime.state.timestamp;
    try {
      await saveEnvToDB(env, {
        runtimeTxs: [], entityInputs: [{ entityId: replica.entityId, signerId: replica.signerId, proposedFrame }],
      }, [], new Map([[replicaKey, entityContext]]));
      setRuntimeDeliveryReady(env, false);
      const newSession = await login(await challenge());
      const receipt = await call('command/commit', submission, newSession);
      expect(receipt.status).toBe(200);
      expect(await receipt.json()).toEqual({
        status: 'committed', digest, frameHash: proposedFrame.hash, entityHeight: 1, runtimeHeight: 1,
      });
      expect((await call('ack/commit', submission, newSession)).status).toBe(409);
      expect((await call('command/commit', { ...submission, signatures: [...signatures].reverse() }, newSession)).status).toBe(403);
      expect(env.runtimeMempool.entityInputs).toHaveLength(0);
      expect(await getPersistedLatestHeight(env)).toBe(1);
    } finally {
      await closeRuntimeDb(env);
      await closeInfraDb(env);
    }
  });

  test('one wallet session resolves both certified Entity bindings and refuses a cross-stack peer', async () => {
    const { wallet, replica, hub, env, challenge, login, call } = setup();
    const otherStack = {
      ...jurisdiction, name: 'Other', chainId: 421_614,
      depositoryAddress: address('b1'), entityProviderAddress: address('b2'),
    };
    const other = replicaFor(wallet, false, 2n, otherStack);
    env.state.eReplicas.set(`${other.entityId}:${other.signerId}`, other);
    env.state.jReplicas.set(otherStack.name, createTestJReplica({
      name: otherStack.name, chainId: otherStack.chainId,
      contracts: { depository: otherStack.depositoryAddress, entityProvider: otherStack.entityProviderAddress },
    }));

    const cookie = await login(await challenge());
    const session = await call('session', undefined, cookie);
    expect(await session.json()).toMatchObject({
      entities: [
        { entityId: replica.entityId, chainId: jurisdiction.chainId },
        { entityId: other.entityId, chainId: otherStack.chainId },
      ],
    });
    expect((await call('j-prefix/prepare', { entityId: replica.entityId })).status).toBe(401);
    expect((await call('j-prefix/prepare', { entityId: other.entityId }, cookie)).status).toBe(403);
    expect((await call('j-prefix/prepare', { entityId: hub.entityId }, cookie)).status).toBe(403);
    expect((await call('j-prefix/prepare', { entityId: replica.entityId, height: 10 }, cookie)).status).toBe(400);
    const emptyJPrefix = await call('j-prefix/prepare', { entityId: replica.entityId }, cookie);
    expect(emptyJPrefix.status).toBe(200);
    expect(await emptyJPrefix.json()).toMatchObject({
      runId: 'original-funded-run', chainId: jurisdiction.chainId, scannedThroughHeight: 0, certifiedThroughHeight: 0, pending: null,
    });
    const crossStack = await call('command/prepare', {
      entityId: other.entityId, targetEntityId: hub.entityId, tokenId: 1, creditAmount: '100',
    }, cookie);
    expect(crossStack.status).toBe(409);
    expect(await crossStack.json()).toEqual({ error: 'HOSTED_COUNTERPARTY_STACK_UNAVAILABLE' });
  });
});
