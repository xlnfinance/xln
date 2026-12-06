import { strict as assert } from 'node:assert';
import { readHostedWalletSignature } from '../../../core/api/server/hosted-wallet/command';
import { createHostedWalletApi } from '../../../core/api/server/hosted-wallet';
import { hasCertifiedEntityFrameProofShape } from '../../../core/entity/consensus/frame/phase-views';
import type { JEvent } from '../../../core/jurisdiction/adapter/types';
import { readPersistedFrameJournal } from '../../../core/runtime';
import { ensureRuntimeInfrastructure } from '../../../core/runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../core/runtime/envelope/p2p-lifecycle';
import { collectReplicaMempoolWakeInputs } from '../../../core/runtime/loop/loop-work';
import { getRuntimeCommandReadiness, transitionRuntimeLifecycle } from '../../../core/runtime/replica/lifecycle';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { pump, readEntity, snapshot } from './scan';
import type { FrameSigningRequest } from './typed-data';
import type { ProbeConfig } from './worker';

export type JEventPreparation = {
  digest: string;
  scannedThroughHeight: number;
  frameHeight: number;
  frameHash: string;
  parentFrameHash: string;
  manifest: FrameSigningRequest[];
};
export type ProbeDepositReceipt = { blockNumber: number; blockHash: string; transactionHash: string };
export type SendFollowupDeposit = () => Promise<ProbeDepositReceipt>;
export const followupDepositRequest = 'PROBE_SEND_FOLLOWUP_DEPOSIT';

export function readProbeDepositReceipt(events: readonly JEvent[]): ProbeDepositReceipt {
  const event = events.find(entry => entry.name === 'ReserveUpdated');
  assert(event?.blockHash && event.transactionHash);
  return { blockNumber: event.blockNumber, blockHash: event.blockHash.toLowerCase(), transactionHash: event.transactionHash.toLowerCase() };
}

function signHostedChallenge(message: string): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  process.once('message', reply => {
    assert(typeof reply === 'string');
    resolve(reply);
  });
  assert(process.send);
  process.send(message);
  return promise;
}

export async function openHostedApi(env: RuntimeReplica, config: ProbeConfig) {
  const origin = 'http://127.0.0.1:8080';
  const runId = config.hostedRunId;
  assert(runId && !snapshot(env, config).walletKeyPresent);
  const api = createHostedWalletApi({ origin, runId, walletAddress: config.signer });
  const call = async (endpoint: string, body: unknown, cookie?: string, status = 200) => {
    const path = '/api/hosted-wallet/' + endpoint;
    const response = await api(new Request(origin + path, { method: 'POST',
      headers: { origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }), path, env);
    assert(response);
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  const { message, nonce } = await (await call('challenge', { chainId: config.jurisdiction.chainId })).json();
  const session = await call('login', { nonce, signature: await signHostedChallenge(message) });
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  assert(cookie);
  return (endpoint: string, body: unknown, status = 200) => call(endpoint, body, cookie, status);
}

export async function assertHostedSpendingFence(env: RuntimeReplica, config: ProbeConfig) {
  const { entityId, tokenId } = config;
  transitionRuntimeLifecycle(ensureRuntimeInfrastructure(env), 'running');
  const call = await openHostedApi(env, config);
  const intent = { entityId, tokenId, amount: '1000000' };
  setRuntimeDeliveryReady(env, true);
  const ready = await (await call('e2r/prepare', { ...intent, amount: '1' })).json();
  assert.equal(ready.typedData.primaryType, 'EntityCommand');
  setRuntimeDeliveryReady(env, false);

  assert.deepEqual(getRuntimeCommandReadiness(env), { ready: false, reason: 'j-catchup' });
  const before = snapshot(env, config);
  const mempool = structuredClone(env.runtimeMempool);
  const recovery = await (await call('j-prefix/prepare', { entityId })).json();
  assert.equal(recovery.runId, config.hostedRunId);
  assert.equal(recovery.pending.signingRequests[0].typedData.primaryType, 'JPrefixAttestation');
  const refusal = await call('e2r/prepare', intent, 503);
  assert.deepEqual(await refusal.json(), { error: 'RUNTIME_COMMAND_NOT_READY:j-catchup' });
  assert.deepEqual(await (await call('j-prefix/prepare', { entityId })).json(), recovery);
  assert.deepEqual(env.runtimeMempool, mempool);
  assert.deepEqual(snapshot(env, config), before);
  console.log(`PROBE_SPENDING_FENCE ${JSON.stringify({
    status: refusal.status, amount: intent.amount, readyDigest: ready.digest,
    recoveryDigest: recovery.pending.signingRequests[0].digest,
    ...before,
  })}`);
}

async function assertVoteInWal(env: RuntimeReplica, config: ProbeConfig) {
  const { checkpointHeight, attestationProof } = config;
  assert(checkpointHeight && attestationProof);
  const replica = readEntity(env, config);
  assert.equal(replica.jPrefixRound?.certificate?.selected.scannedThroughHeight, config.depositBlock);
  const frames = [];
  for (let height = checkpointHeight + 1; height <= env.state.height; height++) {
    const frame = await readPersistedFrameJournal(env, height);
    assert(frame);
    frames.push(frame);
  }
  const votes = frames.flatMap(frame => frame.runtimeInput.entityInputs)
    .filter(input => input.jPrefixVoteOnly)
    .flatMap(input => [...input.jPrefixAttestations?.values() ?? []]);
  assert.equal(votes.length, 1);
  assert.equal(votes[0]?.scannedThroughHeight, config.depositBlock);
  assert.equal(votes[0]?.signature, readHostedWalletSignature(attestationProof.signature, 'PROBE_SIGNATURE_INVALID'));
  return frames.map(frame => ({
    height: frame.height, canonicalStateHash: frame.canonicalStateHash, postStateHash: frame.postStateHash,
    replicaMetaDigest: frame.replicaMetaDigest, outboxDigest: frame.runtimeOutputsDigest,
  }));
}

export async function attestHostedPrefix(env: RuntimeReplica, config: ProbeConfig, retry: boolean) {
  const proof = config.attestationProof;
  assert(proof);
  ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  setRuntimeDeliveryReady(env, false);
  const call = await openHostedApi(env, config);
  const request = { entityId: config.entityId, digest: proof.digest, signature: proof.signature };
  const before = snapshot(env, config);
  if (!retry) {
    await call('j-prefix/attest', { ...request, signature: proof.rangeSignature }, 403);
    await call('j-prefix/attest', { ...request, digest: `0x${'00'.repeat(32)}` }, 409);
  }
  let response: Response | Error | undefined;
  const submitted = call('j-prefix/attest', request).then(value => { response = value; }, error => { response = error; });
  await pump(env, config, 'hosted J-prefix receipt', () => response !== undefined);
  await submitted;
  assert(response instanceof Response, String(response));
  const receipt = await response.json();
  assert.equal(receipt.status, 'awaitingJEventSignature');
  assert.equal(receipt.digest, proof.digest);
  assert.deepEqual(await (await call('j-prefix/attest', request)).json(), receipt);
  assert.deepEqual(collectReplicaMempoolWakeInputs(env), { entityInputs: [], accountInputs: [] });
  assert.deepEqual(snapshot(env, config), { ...before, walHeight: before.walHeight + Number(!retry) });
  console.log(`PROBE_J_PREFIX_ACCEPTED ${JSON.stringify(receipt)}`);
  console.log(`PROBE_J_PREFIX_FRAMES ${JSON.stringify(await assertVoteInWal(env, config))}`);
}

export async function prepareHostedJEvent(env: RuntimeReplica, config: ProbeConfig) {
  const proof = config.attestationProof;
  assert(proof);
  const before = snapshot(env, config);
  ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  setRuntimeDeliveryReady(env, false);
  const call = await openHostedApi(env, config);
  const { entityId } = config;
  const view = await (await call('j-prefix/prepare', { entityId })).json();
  assert.equal(view.runId, config.hostedRunId);
  assert.equal(view.scannedThroughHeight, before.scanned);
  assert.equal(view.certifiedThroughHeight, before.certified);
  assert.equal(view.pending, null);
  assert(view.pendingJEvent, 'committed J-prefix certificate must restore the proposer signing request');
  assert.equal(view.pendingJEvent.signingRequest.typedData.primaryType, 'JEventRange');
  assert.equal(view.pendingJEvent.signingRequest.digest, proof.rangeDigest);
  assert.equal(view.pendingJEvent.scannedThroughHeight, config.depositBlock);
  const { targetEntityHeight, parentFrameHash } = view.pendingJEvent;
  const request = { entityId, digest: proof.rangeDigest, signature: proof.rangeSignature, targetEntityHeight, parentFrameHash };
  await call('j-prefix/j-event/verify', { ...request, signature: proof.signature }, 403);
  await call('j-prefix/j-event/verify', { ...request, digest: proof.digest }, 409);
  await call('j-prefix/j-event/verify', { ...request, targetEntityHeight: targetEntityHeight + 1 }, 409);
  await call('j-prefix/j-event/verify', { ...request, parentFrameHash: `0x${'00'.repeat(32)}` }, 409);
  const prepared = await (await call('j-prefix/j-event/verify', request)).json();
  assert.equal(prepared.status, 'awaitingFrameSignatures');
  assert.equal(prepared.frame.height, targetEntityHeight);
  assert.equal(prepared.frame.parentFrameHash, parentFrameHash);
  assert.equal(prepared.frame.txs.length, 1);
  assert.equal(prepared.frame.txs[0]?.type, 'j_event');
  assert.equal(prepared.frame.txs[0]?.data.signature, readHostedWalletSignature(proof.rangeSignature, 'PROBE_SIGNATURE_INVALID'));
  assert(prepared.manifest.some((entry: { typedData: { primaryType: string } }) =>
    entry.typedData.primaryType === 'EntityFrameCertificate'));
  assert.deepEqual(await (await call('j-prefix/j-event/verify', request)).json(), prepared);
  assert.deepEqual(snapshot(env, config), before);
  console.log(`PROBE_J_EVENT_PREPARED ${JSON.stringify({
    digest: request.digest, scannedThroughHeight: view.pendingJEvent.scannedThroughHeight,
    frameHeight: prepared.frame.height, frameHash: prepared.frame.hash, parentFrameHash, manifest: prepared.manifest,
  } satisfies JEventPreparation)}`);
}

type HostedCall = Awaited<ReturnType<typeof openHostedApi>>;

async function submitJEventFrame(env: RuntimeReplica, config: ProbeConfig, call: HostedCall) {
  const { attestationProof, frameProof, entityId } = config;
  assert(attestationProof && frameProof);
  const { frameHash, signatures, targetEntityHeight, parentFrameHash } = frameProof;
  const digest = attestationProof.rangeDigest;
  const { frame } = await (await call('j-prefix/j-event/verify', {
    entityId, digest, signature: attestationProof.rangeSignature, targetEntityHeight, parentFrameHash,
  })).json();
  assert.equal(frame.hash, frameHash);
  const request = { entityId, digest, frameHash, signatures };
  await call('j-prefix/j-event/commit', { ...request, signatures: [attestationProof.rangeSignature] }, 403);
  const submit = () => call('j-prefix/j-event/commit', request).then(response => response.json());
  const submissions = Promise.all([submit(), submit()]);
  let settled = false;
  const markSettled = () => { settled = true; };
  void submissions.then(markSettled, markSettled);
  await pump(env, config, 'both signed hosted Entity frame submissions', () => settled);
  const [receipt, duplicateReceipt] = await submissions;
  assert.deepEqual(duplicateReceipt, receipt);
  return receipt;
}

export async function assertCreditInWal(env: RuntimeReplica, config: ProbeConfig, height: number) {
  const { attestationProof, frameProof, depositTxHash, depositBlock } = config;
  assert(attestationProof && frameProof && depositTxHash && depositBlock);
  const wal = await readPersistedFrameJournal(env, height);
  const [submitted] = wal?.runtimeInput.entityInputs ?? [];
  assert.equal(wal?.runtimeInput.entityInputs.length, 1);
  assert(submitted?.entityId === config.entityId && submitted.signerId === config.signer);
  const frame = submitted.proposedFrame;
  assert(frame && hasCertifiedEntityFrameProofShape(frame));
  assert.equal(frame.hash, frameProof.frameHash);
  assert.deepEqual(frame.collectedSigs.get(config.signer), frameProof.signatures.map(signature =>
    readHostedWalletSignature(signature, 'PROBE_SIGNATURE_INVALID')));
  const [range] = frame.txs;
  assert(range?.type === 'j_event' && frame.txs.length === 1);
  assert.equal(range.data.signature, readHostedWalletSignature(attestationProof.rangeSignature, 'PROBE_SIGNATURE_INVALID'));
  const deposits = range.data.blocks.find(block => block.blockNumber === depositBlock)?.events.filter(event =>
    event.type === 'ReserveUpdated' && event.transactionHash === depositTxHash);
  assert.equal(deposits?.length, 1);
}

export async function commitHostedJEvent(env: RuntimeReplica, config: ProbeConfig, retry: boolean) {
  const { frameProof, attestationProof, depositBlock, scanHead, entityId } = config;
  assert(frameProof && attestationProof && depositBlock && scanHead);
  ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  setRuntimeDeliveryReady(env, false);
  const call = await openHostedApi(env, config);
  const request = { entityId, digest: attestationProof.rangeDigest, frameHash: frameProof.frameHash,
    signatures: frameProof.signatures };
  const before = snapshot(env, config);
  const receipt = retry ? await (await call('j-prefix/j-event/commit', request)).json()
    : await submitJEventFrame(env, config, call);
  const credited = snapshot(env, config);
  assert.deepEqual(receipt, { status: 'committed', digest: request.digest, frameHash: request.frameHash,
    entityHeight: frameProof.targetEntityHeight, runtimeHeight: before.walHeight + Number(!retry) });
  assert.deepEqual(credited, { walHeight: receipt.runtimeHeight, certified: depositBlock, scanned: scanHead,
    reserve: '1000001', walletKeyPresent: false });
  assert.equal(BigInt(credited.reserve) - BigInt(before.reserve), retry ? 0n : 1_000_000n);
  assert.deepEqual(await (await call('j-prefix/j-event/commit', request)).json(), receipt);
  await call('j-prefix/j-event/commit', { ...request, signatures: [attestationProof.rangeSignature] }, 403);
  assert.deepEqual(snapshot(env, config), credited);
  const view = await (await call('j-prefix/prepare', { entityId })).json();
  assert.equal(view.runId, config.hostedRunId);
  assert.equal(view.scannedThroughHeight, scanHead);
  assert.equal(view.certifiedThroughHeight, depositBlock);
  assert.equal(view.pendingJEvent, null);
  if (config.followupDeposit) {
    assert.equal(view.pending?.attestation.scannedThroughHeight, config.followupDeposit.blockNumber);
    assert.equal(view.pending?.attestation.tipBlockHash, config.followupDeposit.blockHash);
    assert.equal(view.pending?.attestation.parentFrameHash, frameProof.frameHash);
  } else {
    assert.equal(view.pending, null);
  }
  await assertCreditInWal(env, config, receipt.runtimeHeight);
  console.log(`PROBE_ENTITY_FRAME_COMMITTED ${JSON.stringify(receipt)}`);
}
