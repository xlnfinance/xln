import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { readEntityFrameEventMessages } from '../../../entity/frame-events';
import { safeStringify } from '../../../protocol/serialization';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { expect, test } from 'bun:test';
import { Wallet, ZeroHash } from 'ethers';
import { createEmptyEnv } from '../../../runtime';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { encodeSignedHanko } from '../../../hanko/codec';
import { resolveHankoBoardDelays } from '../../../hanko/claims';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { generateLazyEntityId } from '../../../entity/factory';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import type { AccountReplica } from '../../../types/account';
import { handleDisputeFinalize, handleDisputeStart } from '../../../entity/tx/handlers/dispute';
import { handleJBroadcast, nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { createEmptyBatch, encodeJBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { addReplica, registerTestSigner, addr, entity, installJurisdictions, makeJurisdiction, makeState, openWritableEntityAccounts, putTestAccountPull } from '../../helpers/cross-j';

const peerSigner = new Wallet(`0x${'12'.repeat(32)}`);
const peer = generateLazyEntityId([peerSigner.address.toLowerCase()], 1n);
const owner = entity('01');
const jurisdiction = makeJurisdiction('test', 31337, '21', '22');
const peerHanko = (digest: string) => encodeSignedHanko({ digest, privateKeys: [new Uint8Array(Buffer.from(peerSigner.privateKey.slice(2), 'hex'))], placeholders: [], claims: [{ entityId: peer as `0x${string}`, entityIndexes: [0n], weights: [1n], threshold: 1n, ...resolveHankoBoardDelays() }], memberSignatures: [] });
const putPull = (account: AccountReplica) => putTestAccountPull(account, 'pull', {
  pullId: 'pull', tokenId: 1, amount: 1n,
  fullHash: entity('41'), partialRoot: entity('42'), createdHeight: 1, createdTimestamp: 1000,
  crossJurisdiction: { orderId: 'order', routeHash: entity('43'), leg: 'target' },
});
function setup(putClause: (account: AccountReplica) => void = putPull) {
  const env = createEmptyEnv('dispute-review');
  installJurisdictions(env, jurisdiction);
  env.quietRuntimeLogs = true;
  const state = makeState(owner, addr('31'), jurisdiction, peer);
  state.timestamp = 120_000;
  const account = openWritableEntityAccounts(state).getForWrite(peer)!;
  putClause(account);
  const proof = buildAccountProofBodyFromJurisdictions(env.state, account);
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeProofNonce = 8;
  account.counterpartyDisputeProofProposerIsLeft = false;
  const hash = createDisputeProofHashWithNonce(account.state, proof.proofBodyHash, {
    chainId: 31337, depositoryAddress: addr('21'),
  }, 8, false);
  account.counterpartyDisputeHash = hash;
  account.counterpartyDisputeProofHanko = peerHanko(hash);
  return { env, state, account, proof };
}

const preimage = entity('61');
/** The peer pays us and we already know the secret. */
function setupKnownPayment() {
  const hashlock = hashHtlcSecret(preimage);
  const result = setup(account => {
    account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock, hashlock, timelock: 5_000_000n, revealBeforeHeight: 1_000, amount: 10n, tokenId: 1,
      senderIsLeft: account.state.leftEntity === peer, createdHeight: 1, createdTimestamp: 1_000,
    });
  });
  result.state.paybook.entries.set(hashlock, {
    hashlock, secret: preimage, tokenId: 1, amount: 10n, inboundEntity: peer, createdTimestamp: 1_000,
  });
  return result;
}

test('review 1: unregistered Pull counter-proof cannot queue finalization after timeout', async () => {
  const { env, state, account, proof } = setup();
  state.timestamp = (100 + 3 * 86_400 + 1) * 1_000;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialNonce: 7, initialProposerIsLeft: true,
    initialProofbodyHash: proof.proofBodyHash, disputeStartTimestamp: 100, disputeTimeout: 172_900, jNonce: 0,
    observedOnChain: true, finalizeQueued: false, starterInitialArguments: '0x',
    starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
  };
  const result = await handleDisputeFinalize(createEntityFrameCandidateState(state), {
    type: 'disputeFinalize', data: { counterpartyEntityId: peer },
  }, env);
  expect(result.newState.jBatchState?.batch.disputeFinalizations ?? []).toHaveLength(0);
  expect(result.newState.accounts.get(peer)!.activeDispute!.finalizeQueued).toBe(false);
  expect(readEntityFrameEventMessages(result.newState)).toContain('❌ Counter-proof can no longer be locked on-chain after dispute timeout');
  const registered = openWritableEntityAccounts(result.newState).getForWrite(peer)!;
  registered.activeDispute!.selectedCounterNonce = 8;
  registered.activeDispute!.selectedCounterProposerIsLeft = false;
  registered.activeDispute!.selectedCounterProofbodyHash = proof.proofBodyHash;
  const ready = await handleDisputeFinalize(createEntityFrameCandidateState(result.newState), {
    type: 'disputeFinalize', data: { counterpartyEntityId: peer },
  }, env);
  expect(ready.newState.jBatchState!.batch.disputeFinalizations).toHaveLength(1);
});

test.each([addr('31'), addr('32')])('review 3: active leader %s sends a Pull start ahead of the work already in the draft', async (leader) => {
  const { env, state, account } = setup();
  state.config.validators = [addr('31'), addr('32')];
  state.config.shares = { [addr('31')]: 1n, [addr('32')]: 1n };
  state.leaderState = { view: 1, activeValidatorId: leader, changedAtHeight: 0 };
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1000, readyAfter: 1000, reason: 'test' };
  state.jBatchState = initJBatch();
  state.jBatchState.batch.reserveToReserve.push({ receivingEntity: entity('55'), tokenId: 1, amount: 1n });
  const result = await handleDisputeStart(createEntityFrameCandidateState(state), { type: 'disputeStart', data: { counterpartyEntityId: peer } }, env);
  expect(result.newState.accounts.get(peer)!.status).toBe('disputed');
  expect(result.outputs).toEqual([{
    entityId: owner, signerId: leader, entityTxs: [{ type: 'j_broadcast', data: { automatic: true } }],
  }]);
  const { newState: { jBatchState } } = await handleJBroadcast(createEntityFrameCandidateState(result.newState), { type: 'j_broadcast', data: { automatic: true } }, env);
  expect(jBatchState!.sentBatch!.batch).toMatchObject({ disputeStarts: [{ nonce: 8 }], reserveToReserve: [] });
  expect(jBatchState!.batch).toMatchObject({ disputeStarts: [], reserveToReserve: [{ amount: 1n }] });
  // Nobody signed the transfer, so nothing sends it after the start.
  expect(jBatchState!.autoBroadcastDraft).toBeUndefined();
});

test('the secret of a payment that pays us leaves in the batch before the start', async () => {
  const { env, state, account } = setupKnownPayment();
  state.leaderState = { view: 0, activeValidatorId: addr('31'), changedAtHeight: 0 };
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1000, readyAfter: 1000, reason: 'test' };
  const result = await handleDisputeStart(createEntityFrameCandidateState(state), { type: 'disputeStart', data: { counterpartyEntityId: peer } }, env);
  expect(result.outputs.flatMap(output => output.entityTxs ?? [])).toEqual([{ type: 'j_broadcast', data: { automatic: true } }]);
  const { newState: { jBatchState } } = await handleJBroadcast(createEntityFrameCandidateState(result.newState), { type: 'j_broadcast', data: {} }, env);
  expect(jBatchState!.sentBatch!.batch).toMatchObject({ revealSecrets: [{ secret: preimage }], disputeStarts: [] });
  expect(jBatchState!.batch).toMatchObject({
    revealSecrets: [], disputeStarts: [{ nonce: 8, starterInitialArguments: '0x', starterCounterArguments: '0x' }],
  });
  expect(jBatchState!.autoBroadcastDraft).toBe(true);
});

test('review 3: a Pull start requires a signer and waits behind an immutable sent batch', async () => {
  const { env, state, account } = setup();
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1000, readyAfter: 1000, reason: 'test' };
  state.jBatchState = initJBatch();
  state.jBatchState.batch.reserveToReserve.push({ receivingEntity: entity('55'), tokenId: 1, amount: 1n });
  const tx = { type: 'disputeStart' as const, data: { counterpartyEntityId: peer } };
  state.config.validators = [];
  await expect((async () => handleDisputeStart(createEntityFrameCandidateState(state), tx, env))()).rejects.toThrow('DISPUTE_START_CROSS_J_BROADCAST_SIGNER_MISSING');
  state.config.validators = [addr('31')];
  state.leaderState = { view: 0, activeValidatorId: addr('31'), changedAtHeight: 0 };
  const broadcast = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: {} }, env);
  const sent = broadcast.newState.jBatchState!.sentBatch;
  const result = await handleDisputeStart(createEntityFrameCandidateState(broadcast.newState), tx, env);
  expect(result.outputs).toEqual([]);
  expect(result.newState.jBatchState!.sentBatch).toEqual(sent);
  expect(result.newState.jBatchState!.batch.disputeStarts).toHaveLength(1);
  expect(result.newState.jBatchState!.autoBroadcastDraft).toBe(true);
});

// Its executor may mine the settlement any time. Then nonce 8 is spent, and a start signed with it reverts for ever:
// our money stays locked, and every batch that carries this start fails with it.
test('a dispute starts with the proof that follows a signed settlement, not with the one the settlement voids', async () => {
  const { env, state, account, proof } = setup();
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1000, readyAfter: 1000, reason: 'test' };
  const disputeHash = createDisputeProofHashWithNonce(
    account.state, proof.proofBodyHash, { chainId: 31337, depositoryAddress: addr('21') }, 10, true,
  );
  const peerIsLeft = account.state.leftEntity === peer;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 9,
    postSettlementDisputeProof: {
      nonce: 10, proposerIsLeft: true, proofBodyHash: proof.proofBodyHash, disputeHash,
      [peerIsLeft ? 'leftHanko' : 'rightHanko']: peerHanko(disputeHash),
    },
  } as never;
  const { newState } = await handleDisputeStart(createEntityFrameCandidateState(state), { type: 'disputeStart', data: { counterpartyEntityId: peer } }, env);
  expect(newState.jBatchState!.batch.disputeStarts).toMatchObject([
    { nonce: 10, proposerIsLeft: true, proofbodyHash: proof.proofBodyHash, sig: peerHanko(disputeHash) },
  ]);
});

test('review 4: native TRON appointments are built and admitted for TronSigner submission', async () => {
  const { buildDelayedLastResortAppointments } = await import('../../../node/watchtower/last-resort-appointment');
  const { deriveRuntimeSignerPrivateKey } = await import('../../../node/storage/recovery/bundle/seed-identity');
  const { buildTowerAppointmentOwnerMessage } = await import('../../../node/storage/recovery/bundle/crypto');
  const { handleTowerAppointment } = await import('../../../node/watchtower/http');
  const { createWatchtowerStore } = await import('../../../node/watchtower/store');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { env, state, proof } = setup();
  const { decodeTowerProofBody } = await import('../../../node/storage/recovery/tower-proof-body');
  const body = decodeTowerProofBody(proof.proofBodyStruct);
  const half = Math.floor((Number(body.leftResponseSeconds) + Number(body.rightResponseSeconds)) / 2);
  const seed = 'test test test test test test test test test test test junk';
  const ownerWallet = new Wallet(deriveRuntimeSignerPrivateKey(seed, 0));
  const runtimeId = ownerWallet.address.toLowerCase();
  const encryptedBundle = {
    version: 1 as const, runtimeId, lookupKey: entity('61'), height: 1, createdAt: Date.now(),
    bundleHash: entity('62'), iv: '0x1234', ciphertext: '0xabcd',
  };
  const context = { runtimeId, seed, jReplicas: env.state.jReplicas, tower: { url: 'https://tower.example' },
    towerSignerAddress: addr('63'), encryptedBundle };
  const watched = { entityId: owner, signerDerivationIndex: 0, chainId: 31337,
    depositoryAddress: addr('21'), rpcUrl: 'https://rpc.example', entityState: state };
  const evm = await buildDelayedLastResortAppointments(context, [watched]);
  expect(evm.failures).toEqual([]);
  expect(evm.uploads).toHaveLength(1);
  const tron = await buildDelayedLastResortAppointments(context, [{ ...watched, chainId: 728126428 }]);
  expect(tron.failures).toEqual([]);
  expect(tron.uploads).toHaveLength(1);
  const appointment = tron.uploads[0]!.appointment;
  expect(evm.uploads[0]!.appointment.lastResortPayload?.lastResortWindowSeconds).toBe(half);
  expect(appointment.lastResortPayload?.lastResortWindowSeconds).toBe(half);
  appointment.ownerProof.signature = await ownerWallet.signMessage(buildTowerAppointmentOwnerMessage(
    runtimeId, 'delayed_last_resort', appointment.lookupKey, appointment.slot, appointment.bundle,
    appointment.ownerProof.signedAt, appointment.lastResortPayload,
  ));
  const path = await mkdtemp('/tmp/fixdispute-tower-');
  const store = createWatchtowerStore({ dbPath: path });
  try {
    const response = await handleTowerAppointment(new Request('http://tower/api/tower/appointment', {
      method: 'PUT', body: safeStringify(appointment),
    }), store);
    expect(await response.json()).toMatchObject({ ok: true });
  } finally {
    await store.close();
    await rm(path, { recursive: true, force: true });
  }
});

test('a tower appointment hands over the known payment secrets apart from the arguments', async () => {
  const { buildDelayedLastResortAppointments } = await import('../../../node/watchtower/last-resort-appointment');
  const { decodeTowerCounterDisputeRemedy } = await import('../../../node/watchtower/action');
  const { deriveRuntimeSignerPrivateKey } = await import('../../../node/storage/recovery/bundle/seed-identity');
  const { env, state, account } = setupKnownPayment();
  const seed = 'test test test test test test test test test test test junk';
  const runtimeId = new Wallet(deriveRuntimeSignerPrivateKey(seed, 0)).address.toLowerCase();
  const { uploads, failures } = await buildDelayedLastResortAppointments({
    runtimeId, seed, jReplicas: env.state.jReplicas, tower: { url: 'https://tower.example' }, towerSignerAddress: addr('63'),
    encryptedBundle: {
      version: 1, runtimeId, lookupKey: entity('61'), height: 1, createdAt: 1, bundleHash: entity('62'), iv: '0x1234', ciphertext: '0xabcd',
    },
  }, [{ entityId: owner, signerDerivationIndex: 0, chainId: 31337, depositoryAddress: addr('21'), rpcUrl: 'https://rpc.example', entityState: state }]);
  expect(failures).toEqual([]);
  const remedy = await decodeTowerCounterDisputeRemedy(
    uploads[0]!.appointment.lastResortPayload!.encryptedRemedy, account.state.watchSeed,
  );
  expect(remedy.paymentSecrets).toEqual([preimage]);
  expect(remedy.latestProof).toMatchObject({ leftArguments: '0x', rightArguments: '0x' });
});

test.each(['exact', 'nonce', 'role', 'body', 'hash'] as const)(
  'review 2: only the exact pending identity accepts certified N8 before T (%s)', async mismatch => {
  const { proposeAccountFrame } = await import('../../../account/consensus');
  const { createAccountConsensusContext } = await import('../../../entity/account/account-consensus-context');
  const { applyJEventRange } = await import('../../helpers/j-history');
  const { encodeInt512, decodeInt512 } = await import('../../../protocol/crypto/abi-money');
  const { env, state, account } = setup();
  // N7 is still the committed head; N8 transfers one unit and has no peer ACK.
  account.state.pulls = PersistentAccountStateMap.empty('pulls');
  const committed = buildAccountProofBodyFromJurisdictions(env.state, account);
  account.counterpartyDisputeProofNonce = 7;
  account.counterpartyDisputeProofBodyHash = committed.proofBodyHash;
  delete account.counterpartyDisputeHash;
  account.proofHeader.nextProofNonce = 8;
  account.mempool = [{ type: 'direct_payment', data: {
    tokenId: 1, amount: 1n, route: [peer], fromEntityId: owner, toEntityId: peer, deliveryMode: 'direct',
  } }];
  await proposeAccountFrame(createAccountConsensusContext(env), account, state.timestamp);
  expect(account.pendingFrame).toBeDefined();
  const pending = { ...account.pendingAccountInput!.proposal.disputeHanko! };
  expect(pending.proofNonce).toBe(8);
  expect(pending.proofBodyHash).not.toBe(committed.proofBodyHash);
  const signer = registerTestSigner(env, 'review-2');
  state.config.validators = [signer];
  state.config.shares = { [signer]: 1n };
  addReplica(env, state, signer);
  const body = { ...committed.proofBodyStruct,
    offdeltas: committed.proofBodyStruct.offdeltas.map(value => encodeInt512(decodeInt512(value) - 1n)),
  };
  const { hashProofBodyStruct } = await import('../../../protocol/dispute/proof-builder');
  expect(hashProofBodyStruct(body)).toBe(pending.proofBodyHash);
  const event = { type: 'DisputeStarted' as const, data: {
    sender: peer, counterentity: owner, nonce: '8', proposerIsLeft: true,
    proofbodyHash: pending.proofBodyHash, initialProofbody: body,
    watchSeed: body.watchSeed, starterInitialArguments: '0x', starterCounterArguments: '0x',
    starterCounterProofbodyHash: ZeroHash, disputeStartTimestamp: 100,
    disputeTimeout: 100 + Number(body.leftResponseSeconds) + Number(body.rightResponseSeconds),
    leftResponseSeconds: Number(body.leftResponseSeconds), rightResponseSeconds: Number(body.rightResponseSeconds),
  } };
  const candidate = account.pendingAccountInput!.proposal.disputeHanko!;
  if (mismatch === 'nonce') candidate.proofNonce = 9;
  if (mismatch === 'role') candidate.proposerIsLeft = false;
  if (mismatch === 'body') candidate.proofBodyHash = committed.proofBodyHash;
  if (mismatch === 'hash') candidate.hash = ZeroHash;
  const result = await applyJEventRange(state, {
    from: signer, jurisdictionRef: jurisdiction.name, event,
    observedAt: 1, blockNumber: 1, blockHash: entity('ab'),
  }, env);
  const frozen = result.newState.accounts.get(peer)!;
  expect(frozen.pendingFrame).toBeUndefined();
  expect(frozen.pendingAccountInput).toBeUndefined();
  expect(buildAccountProofBodyFromJurisdictions(env.state, frozen).proofBodyHash).toBe(committed.proofBodyHash);
  // Any other body is unknown to our state. Its exit waits for T and our own time after it: a tower or another device
  // may hold a newer state.
  expect(result.newState.jBatchState?.batch.disputeFinalizations.map(exit => exit.submitNotBeforeTimestamp))
    .toEqual([mismatch === 'exact' ? undefined : event.data.disputeTimeout + event.data.leftResponseSeconds]);
  const replayed = await applyJEventRange(state, {
    from: signer, jurisdictionRef: jurisdiction.name, event,
    observedAt: 1, blockNumber: 1, blockHash: entity('ab'),
  }, env);
  expect(encodeJBatch(replayed.newState.jBatchState!.batch)).toBe(encodeJBatch(result.newState.jBatchState!.batch));
  const expected = createEmptyBatch();
  expected.disputeFinalizations.push({
    counterentity: peer, initialNonce: 8, finalNonce: 8, proposerIsLeft: true,
    initialProofbodyHash: pending.proofBodyHash, finalProofbody: body,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
  });
  expect(encodeJBatch(result.newState.jBatchState!.batch)).toBe(encodeJBatch(expected));
});

/** Another peer's queued exit, parked: no batch takes it before its time. */
const foreignExit = (proof: ReturnType<typeof setup>['proof'], submitNotBeforeTimestamp: number) => ({
  counterentity: entity('77'), initialNonce: 1, finalNonce: 1, initialProposerIsLeft: true, finalProposerIsLeft: true,
  initialProofbodyHash: proof.proofBodyHash, finalProofbody: proof.proofBodyStruct,
  starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: true, cooperative: false,
  submitNotBeforeTimestamp,
}) as never;

test("a Pull start does not wait for another peer's exit, which may be parked for a day", async () => {
  const { env, state, account, proof } = setup();
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1000, readyAfter: 1000, reason: 'test' };
  state.jBatchState = initJBatch();
  state.jBatchState.batch.disputeFinalizations.push(foreignExit(proof, 100_000));
  const { newState } = await handleDisputeStart(createEntityFrameCandidateState(state), { type: 'disputeStart', data: { counterpartyEntityId: peer } }, env);
  expect(newState.jBatchState!.batch.disputeStarts).toHaveLength(1);
  expect(newState.jBatchState!.batch.disputeFinalizations).toHaveLength(1);
});

test("a finalize joins the queue beside another peer's parked exit and leaves first", async () => {
  // With one slot for the whole draft, a peer's exit parked for a day held back every
  // other dispute of the Entity, or halted it.
  const { env, state, account, proof } = setup();
  state.timestamp = (100 + 3 * 86_400 + 1) * 1_000;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialNonce: 7, initialProposerIsLeft: true,
    initialProofbodyHash: proof.proofBodyHash, disputeStartTimestamp: 100, disputeTimeout: 172_900, jNonce: 0,
    observedOnChain: true, finalizeQueued: false, starterInitialArguments: '0x',
    starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
    selectedCounterNonce: 8, selectedCounterProposerIsLeft: false, selectedCounterProofbodyHash: proof.proofBodyHash,
  };
  state.jBatchState = initJBatch();
  state.jBatchState.batch.disputeFinalizations.push(foreignExit(proof, 345_700));
  const { newState } = await handleDisputeFinalize(createEntityFrameCandidateState(state), { type: 'disputeFinalize', data: { counterpartyEntityId: peer } }, env);
  expect(newState.accounts.get(peer)!.activeDispute!.finalizeQueued).toBe(true);
  const { selected, draft: remainder } = nextBroadcast(newState.jBatchState!, Math.floor(state.timestamp / 1000), false)!;
  expect(selected.disputeFinalizations.map(exit => exit.counterentity)).toEqual([peer]);
  expect(remainder.disputeFinalizations.map(exit => exit.counterentity)).toEqual([entity('77')]);
});

test('a wake that broadcasts before any draft exists is a no-op, not a rejected frame', async () => {
  const env = createEmptyEnv('broadcast-without-draft');
  const state = makeState(entity('11'), addr('31'), makeJurisdiction('no-draft', 31_337, '21', '22'), entity('22'));
  delete state.jBatchState;
  const result = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: {} }, env);
  expect(result.jOutputs ?? []).toEqual([]);
  expect(result.newState.jBatchState).toBeUndefined();
});
