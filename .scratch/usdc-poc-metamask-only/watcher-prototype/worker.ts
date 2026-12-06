// Isolated Runtime writer for the local watcher prototype.
import { strict as assert } from 'node:assert';
import { prewarmNumericSigners, registerSignerKey } from '../../../core/account/crypto';
import type { prepareHostedJPrefix } from '../../../core/api/server/hosted-wallet/j-prefix/prepare';
import { createJAdapter } from '../../../core/jurisdiction/adapter';
import { hashJPrefixAttestation } from '../../../core/jurisdiction/machine/history/j-prefix-consensus';
import { deserializeTaggedJson, serializeTaggedJson } from '../../../core/protocol/serialization';
import { getBytes, JsonRpcProvider } from 'ethers';
import { createCheckpointBarrierRuntimeTx } from '../../../core/runtime/checkpoint/barrier';
import { attachLiveJAdapter, getLiveJAdapter } from '../../../core/runtime/j-submit/live-jadapters';
import { createTestEntityImportRuntimeTx } from '../../../core/qa/entity-creation-fixture';
import { closeRuntimeDb, createEmptyEnv, enqueueRuntimeInput, getPersistedLatestHeight,
  loadEnvFromStorageByReplay, processRuntime, readPersistedFrameJournal } from '../../../core/runtime';
import { ensureRuntimeInfrastructure } from '../../../core/runtime/envelope/replica-envelope';
import { setRuntimeDeliveryReady } from '../../../core/runtime/envelope/p2p-lifecycle';
import type { RuntimeReplica } from '../../../core/runtime/types';
import type { JurisdictionImportRequest } from '../../../core/runtime/types';
import { observeLiveCommits, persistPage, prepareOriginalPrefix, pump, replayCommitEvidence, snapshot } from './scan';
import {
  assertCreditInWal, assertHostedSpendingFence, attestHostedPrefix, commitHostedJEvent, followupDepositRequest, openHostedApi, prepareHostedJEvent,
  type ProbeDepositReceipt,
} from './hosted';
import { admitReplacementVote, rejectReorgedFrame } from './reorg';

export type ProbeConfig = {
  runtimeId: string;
  jurisdiction: JurisdictionImportRequest;
  signer: string;
  entityId: string;
  tokenId: number;
  preCheckpointHeight?: number;
  depositBlock?: number;
  depositBlockHash?: string;
  depositTxHash?: string;
  scanHead?: number;
  hostedRunId?: string;
  checkpointHeight?: number;
  attestationProof?: { digest: string; signature: string; rangeDigest: string; rangeSignature: string };
  frameProof?: { frameHash: string; targetEntityHeight: number; parentFrameHash: string; signatures: string[] };
  captureCommitEvidence?: boolean;
  wantFollowupDeposit?: boolean;
  checkSpendingFence?: boolean;
  followupDeposit?: ProbeDepositReceipt;
  replacementDeposit?: ProbeDepositReceipt;
  startupReceiptHeight?: number;
};

const config: ProbeConfig = JSON.parse(process.env['XLN_WATCH_PROBE_CONFIG']!);
const mode = process.argv[2];
const seed = process.env['XLN_WATCH_PROBE_CONTROL_SEED'] ?? null;
const j = config.jurisdiction;
assert(j.chainId === 31337 && /^http:\/\/127\.0\.0\.1:\d+$/.test(j.rpcs[0]!));

async function assertHostedStartupCredit(env: RuntimeReplica, receiptHeight: number) {
  await assertCreditInWal(env, config, receiptHeight);
  const watcherFrames = [];
  for (let height = receiptHeight + 1; height <= env.state.height; height++) {
    const journal = await readPersistedFrameJournal(env, height);
    assert(journal);
    assert.equal(journal.runtimeInput.entityInputs.length, 0);
    assert.equal(journal.runtimeInput.jInputs?.length ?? 0, 0);
    assert.equal(journal.runtimeOutputCount, 0);
    const txs = journal.runtimeInput.runtimeTxs.map(tx => tx.type);
    assert(txs.every(type => type === 'advanceJWatcherCursor' || type === 'observeJRange'), JSON.stringify(txs));
    watcherFrames.push({ height, txs });
  }
  console.log(`PROBE_HOSTED_STARTUP_TAIL ${JSON.stringify(watcherFrames)}`);
}

async function bootstrap() {
  assert(seed);
  const env = createEmptyEnv(seed);
  assert.equal(env.runtimeId, config.runtimeId);
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  env.runtimeConfig.storage = { ...env.runtimeConfig.storage, enabled: true, materializePeriodFrames: 100 };
  prewarmNumericSigners(seed, ['1']);
  const fixtureKey = process.env['XLN_WATCH_PROBE_CONTROL_KEY'];
  if (fixtureKey) registerSignerKey(env, config.signer, getBytes(fixtureKey));
  enqueueRuntimeInput(env, { runtimeTxs: [{ type: 'importJ', data: j }], entityInputs: [] });
  await pump(env, config, 'jurisdiction import', () => env.state.jReplicas.has(j.name));
  enqueueRuntimeInput(env, { runtimeTxs: [createTestEntityImportRuntimeTx(env, {
    entityId: config.entityId, signerId: config.signer,
    data: { isProposer: true, config: { mode: 'proposer-based', threshold: 1n,
      validators: [config.signer], shares: { [config.signer]: 1n }, jurisdiction: {
        address: `jreplica://${j.name}`, name: j.name, chainId: j.chainId, blockTimeMs: j.blockTimeMs,
        depositoryAddress: j.contracts!.depository, entityProviderAddress: j.contracts!.entityProvider,
      } } },
  })], entityInputs: [] });
  await pump(env, config, 'entity import', () => env.state.eReplicas.has(`${config.entityId}:${config.signer}`));
  return env;
}

async function reopen() {
  const replay = await loadEnvFromStorageByReplay(config.runtimeId, seed,
    mode === 'pre-checkpoint' ? config.preCheckpointHeight : undefined);
  assert(replay, 'Original Runtime WAL is missing');
  const { env } = replay;
  env.scenarioMode = true;
  env.quietRuntimeLogs = true;
  if (seed) prewarmNumericSigners(seed, ['1']);
  console.log(`PROBE_REPLAY ${JSON.stringify({ checkpoint: replay.checkpointHeight, head: replay.latestHeight })}`);
  return env;
}

async function openWatcher(env: RuntimeReplica) {
  const live = getLiveJAdapter(env, j.name);
  if (live) {
    if (!live.isWatching()) live.startWatching(env);
    return live;
  }
  const replica = env.state.jReplicas.get(j.name);
  assert(replica);
  const adapter = await createJAdapter({ mode: 'rpc', chainId: j.chainId, rpcUrl: j.rpcs[0], watchPollMs: 125,
    ...(mode === 'hosted-observation' || mode === 'hosted-j-event-reorg' ? { watchOnly: true } : {}),
    fromReplica: { ...replica, watcherConfirmationDepth: 0 } });
  attachLiveJAdapter(env, j.name, adapter);
  adapter.startWatching(env);
  return adapter;
}

async function assertObservedPage(env: RuntimeReplica, height: number, tipHash: string, deposit?: ProbeDepositReceipt) {
  const journal = await readPersistedFrameJournal(env, env.state.height);
  assert(journal);
  assert.equal(journal.runtimeInput.entityInputs.length, 0);
  const observations = journal.runtimeInput.runtimeTxs.filter(tx => tx.type === 'observeJRange');
  assert(observations.some(tx => tx.data.entityId === config.entityId && tx.data.scannedThroughHeight === height &&
    tx.data.tipBlockHash === tipHash));
  if (deposit) {
    assert(observations.flatMap(tx => tx.data.blocks).some(block => block.jHeight === deposit.blockNumber &&
      block.jBlockHash === deposit.blockHash && block.events.some(event =>
        event.type === 'ReserveUpdated' && event.transactionHash === deposit.transactionHash)));
  }
}

async function readPendingJPrefix(env: RuntimeReplica) {
  const call = await openHostedApi(env, config);
  const response = await call('j-prefix/prepare', { entityId: config.entityId });
  const result = deserializeTaggedJson(await response.text()) as ReturnType<typeof prepareHostedJPrefix>;
  const local = env.state.eReplicas.get(`${config.entityId}:${config.signer}`);
  assert(local && result.pending);
  const { attestation, attestationHash } = result.pending;
  assert.equal(result.runId, config.hostedRunId);
  assert.equal(result.runtimeId, config.runtimeId);
  assert.equal(result.chainId, j.chainId);
  assert.equal(result.depositoryAddress.toLowerCase(), j.contracts?.depository?.toLowerCase());
  assert.equal(result.entityProviderAddress.toLowerCase(), j.contracts?.entityProvider?.toLowerCase());
  assert.equal(result.certifiedThroughHeight, snapshot(env, config).certified);
  assert.equal(result.scannedThroughHeight, snapshot(env, config).scanned);
  assert.equal(attestation.entityId, config.entityId);
  assert.equal(attestation.validatorId, config.signer);
  assert.equal(attestation.targetEntityHeight, local.state.height + 1);
  assert.equal(attestation.parentFrameHash, local.state.prevFrameHash);
  assert.equal(attestation.baseHeight, result.certifiedThroughHeight);
  assert.equal(attestation.scannedThroughHeight, config.depositBlock);
  assert.equal(attestation.tipBlockHash, config.depositBlockHash);
  assert.equal(attestationHash, hashJPrefixAttestation(attestation));
  assert.deepEqual(result.pending.signingRequests?.map(request => request.typedData.primaryType),
    ['JPrefixAttestation', 'JEventRange']);
  return result;
}

function sendFollowupDepositRequest() {
  const { promise, resolve } = Promise.withResolvers<ProbeDepositReceipt>();
  process.once('message', reply => {
    const receipt = reply as ProbeDepositReceipt;
    assert(receipt?.blockNumber && receipt.blockHash && receipt.transactionHash);
    resolve(receipt);
  });
  assert(process.send);
  process.send(followupDepositRequest);
  return promise;
}

async function runHostedObservation(env: RuntimeReplica, poll: () => Promise<void>) {
  const { depositBlock, depositBlockHash, depositTxHash, scanHead } = config;
  assert(depositBlock && depositBlockHash && depositTxHash && scanHead && !snapshot(env, config).walletKeyPresent);
  await pump(env, config, 'durable hosted deposit page', () => snapshot(env, config).scanned === depositBlock, poll);
  await assertObservedPage(env, depositBlock, depositBlockHash, {
    blockNumber: depositBlock, blockHash: depositBlockHash, transactionHash: depositTxHash,
  });
  console.log(`PROBE_DEPOSIT_PAGE ${JSON.stringify(snapshot(env, config))}`);
  const original = await readPendingJPrefix(env);
  const { provider } = getLiveJAdapter(env, j.name)!;
  assert(provider instanceof JsonRpcProvider);
  const followup = config.wantFollowupDeposit ? await sendFollowupDepositRequest() : undefined;
  if (followup) assert.equal(followup.blockNumber, depositBlock + 1);
  await provider.send('anvil_mine', [scanHead - (followup?.blockNumber ?? depositBlock)]);
  const tip = await provider.getBlock(scanHead);
  assert(tip?.hash);
  await pump(env, config, 'durable hosted page after deposit', () => snapshot(env, config).scanned === scanHead, poll);
  await assertObservedPage(env, scanHead, tip.hash, followup);
  const advanced = await readPendingJPrefix(env);
  assert.deepEqual(advanced.pending, original.pending);
  if (config.checkSpendingFence) await assertHostedSpendingFence(env, config);
  console.log(`PROBE_J_PREFIX_AFTER_SCAN ${serializeTaggedJson(advanced)}`);
}

async function runStock(env: RuntimeReplica) {
  if (mode === 'hosted-observation') ensureRuntimeInfrastructure(env).hostedWalletSignerId = config.signer;
  const watcher = await openWatcher(env);
  try {
    assert(watcher.pollNow);
    const poll = () => watcher.pollNow!();
    if (mode === 'boot') {
      await pump(env, config, 'baseline certification', () => snapshot(env, config).reserve === '1', poll);
      const beforeCheckpoint = env.state.height;
      enqueueRuntimeInput(env, { runtimeTxs: [createCheckpointBarrierRuntimeTx()], entityInputs: [] });
      await pump(env, config, 'baseline checkpoint', () => env.state.height > beforeCheckpoint);
    } else if (mode === 'hosted-observation') {
      await runHostedObservation(env, poll);
    } else {
      const restored = snapshot(env, config);
      assert.equal(restored.reserve, '1');
      assert.equal(restored.walletKeyPresent, false);
      console.log(`PROBE_RESTORED ${JSON.stringify(restored)}`);
      await poll();
      throw Error(`Expected native watcher to halt at a missing user signature: ${JSON.stringify(snapshot(env, config))}`);
    }
  } finally {
    await watcher.stopWatchingAndWait();
    await watcher.close();
  }
}

async function scanWithoutSignature(env: RuntimeReplica) {
  assert(!env.runtimeSeed);
  const provider = new JsonRpcProvider(j.rpcs[0], j.chainId, { batchMaxCount: 1, cacheTimeout: -1 });
  const baseline = snapshot(env, config);
  try {
    const depositTip = await persistPage(env, config, provider, config.depositBlock!);
    assert.equal(depositTip, config.depositBlockHash);
    await persistPage(env, config, provider, config.scanHead!);
  } finally {
    provider.destroy();
  }
  const observed = snapshot(env, config);
  assert.equal(observed.certified, baseline.certified);
  assert.equal(observed.reserve, baseline.reserve);
  assert.equal(observed.scanned, config.scanHead);
}

async function creditOriginalObservation(env: RuntimeReplica) {
  assert(seed, 'The native settlement control requires the isolated fixture signer');
  assert.equal(snapshot(env, config).scanned, config.scanHead);
  assert.equal(snapshot(env, config).reserve, '1');
  const attestation = prepareOriginalPrefix(env, config);
  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [attestation] });
  await pump(env, config, 'original deposit credit', () => snapshot(env, config).reserve === '1000001');
  assert.equal(snapshot(env, config).certified, config.depositBlock);
  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [attestation] });
  await processRuntime(env);
  assert.equal(snapshot(env, config).reserve, '1000001');
}

assert(['boot', 'stock', 'scan', 'inspect', 'credit', 'pre-checkpoint', 'hosted-observation', 'hosted-admit', 'hosted-retry',
  'hosted-j-event', 'hosted-j-event-commit', 'hosted-j-event-retry', 'hosted-j-event-reorg', 'hosted-replacement-vote',
  'hosted-startup-inspect'].includes(mode!));
const env = mode === 'boot' ? await bootstrap() : await reopen();
const liveEvidence = config.captureCommitEvidence &&
  (mode === 'hosted-observation' || mode === 'hosted-admit' || mode === 'hosted-j-event-commit')
  ? observeLiveCommits(env, config) : undefined;
try {
  if (mode === 'boot' || mode === 'stock' || mode === 'hosted-observation') await runStock(env);
  if (mode === 'scan') await scanWithoutSignature(env);
  if (mode === 'credit') await creditOriginalObservation(env);
  if (mode === 'hosted-admit' || mode === 'hosted-retry') await attestHostedPrefix(env, config, mode === 'hosted-retry');
  if (mode === 'hosted-j-event') await prepareHostedJEvent(env, config);
  if (mode === 'hosted-j-event-reorg') await rejectReorgedFrame(env, config, openWatcher);
  if (mode === 'hosted-replacement-vote') await admitReplacementVote(env, config);
  if (mode === 'hosted-startup-inspect') {
    assert(config.startupReceiptHeight);
    await assertHostedStartupCredit(env, config.startupReceiptHeight);
  }
  if (mode === 'hosted-j-event-commit' || mode === 'hosted-j-event-retry') {
    await commitHostedJEvent(env, config, mode === 'hosted-j-event-retry');
  }
  if (mode === 'hosted-j-event-retry') {
    console.log(`PROBE_REPLAYED_FRAME_EVIDENCE ${JSON.stringify(await replayCommitEvidence(env, config))}`);
  }
  if (mode === 'inspect' && config.hostedRunId) {
    setRuntimeDeliveryReady(env, false);
    const restored = await readPendingJPrefix(env);
    console.log(`PROBE_J_PREFIX_RESTORED ${serializeTaggedJson(restored)}`);
  }
  const result = snapshot(env, config);
  assert.equal(await getPersistedLatestHeight(env), result.walHeight);
  if (liveEvidence) {
    console.log(`PROBE_LIVE_FRAME_EVIDENCE ${JSON.stringify(await liveEvidence.read())}`);
  }
  console.log(`PROBE_RESULT ${JSON.stringify(result)}`);
} finally {
  liveEvidence?.close();
  await closeRuntimeDb(env);
  if (process.connected) process.disconnect?.();
}
