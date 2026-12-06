import { strict as assert } from 'node:assert';
import type { JsonRpcProvider } from 'ethers';
import { readHostedWalletSignature } from '../../../core/api/server/hosted-wallet/command';
import type { prepareHostedJPrefix } from '../../../core/api/server/hosted-wallet/j-prefix/prepare';
import { createJAdapter, type JAdapter } from '../../../core/jurisdiction/adapter';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../core/protocol/serialization';
import { readPersistedFrameJournal } from '../../../core/runtime';
import { ensureRuntimeInfrastructure } from '../../../core/runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../core/runtime/envelope/p2p-lifecycle';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { openHostedApi, readProbeDepositReceipt, type ProbeDepositReceipt } from './hosted';
import { pump, readEntity, snapshot } from './scan';
import type { ProbeConfig } from './worker';

export const reorgDepositRequest = 'PROBE_REPLACE_DEPOSIT';

export async function replaceAnvilDeposit(
  provider: JsonRpcProvider, checkpoint: Awaited<ReturnType<JAdapter['snapshot']>>, config: ProbeConfig,
  fixtureKey: Uint8Array, tokenAddress: string, amount: bigint,
): Promise<ProbeDepositReceipt> {
  const { chainId, rpcs, contracts, entityProviderDeploymentBlock } = config.jurisdiction;
  assert.equal(await provider.send('evm_revert', [checkpoint]), true);
  assert.equal(await provider.getTransactionReceipt(config.depositTxHash!), null);
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl: rpcs[0],
    fromReplica: { contracts, entityProviderDeploymentBlock } });
  try {
    const events = await adapter.externalTokenToReserve(fixtureKey, config.entityId, tokenAddress, amount);
    const deposit = readProbeDepositReceipt(events);
    const { blockNumber, blockHash, transactionHash } = deposit;
    assert.equal(blockNumber, config.depositBlock);
    assert.notEqual(blockHash.toLowerCase(), config.depositBlockHash);
    assert.notEqual(transactionHash.toLowerCase(), config.depositTxHash);
    assert.equal(await adapter.getReserves(config.entityId, config.tokenId), amount + 1n);
    await provider.send('anvil_mine', [config.scanHead! - blockNumber]);
    return deposit;
  } finally {
    await adapter.close();
  }
}

function requestReplacement(): Promise<ProbeDepositReceipt> {
  const { promise, resolve } = Promise.withResolvers<ProbeDepositReceipt>();
  process.once('message', reply => {
    const receipt = reply as ProbeDepositReceipt;
    assert(receipt?.blockNumber && receipt.blockHash && receipt.transactionHash);
    resolve(receipt);
  });
  assert(process.send);
  process.send(reorgDepositRequest);
  return promise;
}

async function observeReplacement(env: RuntimeReplica, config: ProbeConfig, watcher: JAdapter, replacement: ProbeDepositReceipt) {
  const before = snapshot(env, config);
  const { entityId, scanHead } = config;
  assert(watcher.pollNow && scanHead);
  const poll = () => watcher.pollNow!();
  await pump(env, config, 'durable reorg rewind', () => snapshot(env, config).scanned === before.certified, poll);
  const rewindHeight = env.state.height;
  const journal = await readPersistedFrameJournal(env, rewindHeight);
  assert(journal && rewindHeight > before.walHeight);
  const rewind = journal.runtimeInput.runtimeTxs.find(tx => tx.type === 'rewindJHistory');
  assert(rewind && rewind.data.entityId === entityId && rewind.data.conflictingHeight > before.certified);
  const competingBlock = await watcher.provider.getBlock(rewind.data.conflictingHeight);
  assert.equal(rewind.data.conflictingBlockHash, competingBlock?.hash?.toLowerCase());
  await pump(env, config, 'authenticated replacement page', () => snapshot(env, config).scanned === scanHead, poll);
  const observations = await readPersistedFrameJournal(env, env.state.height);
  assert(observations && observations.height > rewindHeight);
  assert(observations.runtimeInput.runtimeTxs.some(tx => tx.type === 'observeJRange' && tx.data.entityId === entityId &&
    tx.data.blocks.some(block => block.jHeight === replacement.blockNumber && block.jBlockHash === replacement.blockHash &&
      block.events.some(event => event.type === 'ReserveUpdated' && event.transactionHash === replacement.transactionHash))));
  assert.deepEqual(snapshot(env, config), { ...before, walHeight: observations.height });
  return { rewindHeight, observationHeight: observations.height };
}

export async function rejectReorgedFrame(
  env: RuntimeReplica, config: ProbeConfig, openWatcher: (env: RuntimeReplica) => Promise<JAdapter>,
) {
  const { attestationProof, frameProof, entityId } = config;
  assert(attestationProof && frameProof);
  ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  setRuntimeDeliveryReady(env, false);
  const call = await openHostedApi(env, config);
  const { targetEntityHeight, parentFrameHash, frameHash, signatures } = frameProof;
  const vote = { entityId, digest: attestationProof.digest, signature: attestationProof.signature };
  const range = { entityId, digest: attestationProof.rangeDigest, signature: attestationProof.rangeSignature,
    targetEntityHeight, parentFrameHash };
  const { frame } = await (await call('j-prefix/j-event/verify', range)).json();
  assert.equal(frame.hash, frameHash);
  const { height: entityHeight, prevFrameHash } = readEntity(env, config).state;
  const replacement = await requestReplacement();
  const watcher = await openWatcher(env);
  let observed;
  try {
    observed = await observeReplacement(env, config, watcher, replacement);
  } finally {
    await watcher.stopWatchingAndWait();
    await watcher.close();
  }
  const beforeReject = snapshot(env, config);
  const errors = await Promise.all([
    call('j-prefix/attest', vote, 409),
    call('j-prefix/j-event/verify', range, 409),
    call('j-prefix/j-event/commit', { entityId, digest: range.digest, frameHash, signatures }, 409),
  ].map(async response => (await response).json()));
  assert.deepEqual(errors.map(error => error.error), [
    'HOSTED_J_PREFIX_VOTE_STALE', 'HOSTED_J_EVENT_STALE', 'HOSTED_FRAME_STALE',
  ]);
  assert.deepEqual(snapshot(env, config), beforeReject);
  assert.equal(readEntity(env, config).state.height, entityHeight);
  assert.equal(readEntity(env, config).state.prevFrameHash, prevFrameHash);
  const body = await (await call('j-prefix/prepare', { entityId })).text();
  const view = deserializeTaggedJson(body) as ReturnType<typeof prepareHostedJPrefix>;
  assert(view.pending && !view.pendingJEvent);
  assert.equal(view.runId, config.hostedRunId);
  assert.equal(view.pending.attestation.tipBlockHash, replacement.blockHash);
  assert.equal(view.pending.attestation.targetEntityHeight, targetEntityHeight);
  assert.equal(view.pending.attestation.parentFrameHash, parentFrameHash);
  assert.notEqual(view.pending.signingRequests[0]?.digest, vote.digest);
  assert.notEqual(view.pending.signingRequests[1]?.digest, range.digest);
  console.log(`PROBE_REORG_REJECTED ${serializeTaggedJson({ replacement, ...observed, errors, view })}`);
}

export function readReplacementEvidence(wire: unknown) {
  const evidence = deserializeTaggedJson(JSON.stringify(wire)) as {
    replacement: ProbeDepositReceipt; view: ReturnType<typeof prepareHostedJPrefix>;
  };
  assert(evidence.view.pending);
  return { replacement: evidence.replacement, pending: evidence.view.pending, depositoryAddress: evidence.view.depositoryAddress };
}

export async function admitReplacementVote(env: RuntimeReplica, config: ProbeConfig) {
  const { attestationProof, replacementDeposit, entityId } = config;
  assert(attestationProof && replacementDeposit);
  ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  setRuntimeDeliveryReady(env, false);
  const call = await openHostedApi(env, config);
  const before = snapshot(env, config);
  const request = { entityId, digest: attestationProof.digest, signature: attestationProof.signature };
  const submitted = call('j-prefix/attest', request).then(response => response.json());
  let settled = false;
  const markSettled = () => { settled = true; };
  void submitted.then(markSettled, markSettled);
  await pump(env, config, 'durable replacement vote', () => settled);
  const receipt = await submitted;
  assert.equal(receipt.status, 'awaitingJEventSignature');
  assert.equal(receipt.digest, attestationProof.digest);
  assert.equal(receipt.scannedThroughHeight, replacementDeposit.blockNumber);
  assert.equal(readEntity(env, config).jPrefixRound?.certificate?.selected.tipBlockHash, replacementDeposit.blockHash);
  assert.deepEqual(snapshot(env, config), { ...before, walHeight: before.walHeight + 1 });
  const journal = await readPersistedFrameJournal(env, env.state.height);
  const vote = journal?.runtimeInput.entityInputs.find(input => input.jPrefixVoteOnly)?.jPrefixAttestations?.get(config.signer);
  assert.equal(vote?.tipBlockHash, replacementDeposit.blockHash);
  assert.equal(vote?.signature, readHostedWalletSignature(attestationProof.signature, 'PROBE_SIGNATURE_INVALID'));
  assert.deepEqual(await (await call('j-prefix/attest', request)).json(), receipt);
  assert.equal(env.state.height, before.walHeight + 1);
  const view = await (await call('j-prefix/prepare', { entityId })).json();
  assert.equal(view.pendingJEvent?.signingRequest.digest, attestationProof.rangeDigest);
  console.log(`PROBE_REORG_REPLACEMENT_VOTE ${JSON.stringify(receipt)}`);
}
