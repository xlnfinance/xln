// Proposal probe: persist authenticated J input while the wallet is unavailable.
import { strict as assert } from 'node:assert';
import { getSignerPrivateKeyIfAvailable } from '../../../core/account/crypto';
import { buildJEventObservationInput } from '../../../core/jurisdiction/adapter/events/event-observation';
import { readAuthenticatedReceiptRange } from '../../../core/jurisdiction/adapter/receipt-root';
import { prepareAuthenticatedWatcherIngress } from '../../../core/jurisdiction/adapter/rpc-public';
import { decodeAuthenticatedWatcherEvents } from '../../../core/jurisdiction/adapter/rpc-watcher-events';
import { buildTrackedExternalOwners } from '../../../core/jurisdiction/adapter/rpc-watcher-inputs';
import type { JEvent } from '../../../core/jurisdiction/adapter/types';
import { getJEventJurisdictionRef } from '../../../core/jurisdiction/machine/event-observation';
import { getValidatorJExpectedBlockHash, recordValidatorJHistory } from '../../../core/jurisdiction/machine/local-history';
import { markLocalJAuthorityRuntimeTx } from '../../../core/jurisdiction/machine/registration-evidence';
import { buildLocalJPrefixAttestation } from '../../../core/jurisdiction/machine/history/j-prefix-consensus';
import {
  closeRuntimeDb, enqueueRuntimeInput, getPersistedLatestHeight, loadEnvFromStorageByReplay,
  processRuntime, readPersistedFrameJournal, registerRuntimeFrameCommitCallback, replayRecoveryFrameJournals,
} from '../../../core/runtime';
import {
  beginRuntimeParityEvidence, discardRuntimeParityEvidence, finishRuntimeParityEvidence,
} from '../../../core/runtime/observability/parity-evidence';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { buildHltEntityEffectEvidence } from '../../../core/scripts/operations/hlt/replay/entity-effect-evidence';
import { buildHltEntityFrameEventEvidenceFromEvents } from '../../../core/scripts/operations/hlt/replay/entity-frame-event-evidence';
import { computeCanonicalEntityHashesFromEnv, computeCanonicalStateHashFromEnv } from '../../../core/storage/canonical-hash';
import type { FrameLogEntry } from '../../../core/types/logging';
import type { ProbeConfig } from './worker';
import type { JsonRpcProvider } from 'ethers';

export function readEntity(env: RuntimeReplica, config: ProbeConfig) {
  const replica = env.state.eReplicas.get(`${config.entityId}:${config.signer}`);
  assert(replica, 'Local Entity replica is missing');
  return replica;
}

export function snapshot(env: RuntimeReplica, config: ProbeConfig) {
  const replica = env.state.eReplicas.get(`${config.entityId}:${config.signer}`);
  assert(replica, 'Local Entity replica is missing');
  return { walHeight: env.state.height, certified: replica.state.lastFinalizedJHeight,
    scanned: replica.jHistory?.contiguousThroughHeight ?? replica.state.lastFinalizedJHeight,
    reserve: (replica.state.reserves.get(config.tokenId) ?? 0n).toString(),
    walletKeyPresent: Boolean(getSignerPrivateKeyIfAvailable(env, config.signer)) };
}

export type CompletedProbeWorker = { state: ReturnType<typeof snapshot>; output: string };

export function payload<T>(output: string, label: string): T {
  const line = output.split('\n').find(candidate => candidate.startsWith(`${label} `));
  assert(line, `${label} in ${output}`);
  return JSON.parse(line.slice(label.length + 1)) as T;
}

export async function assertCreditReplay(
  checkpoint: number, recorded: string[], commit: CompletedProbeWorker,
  retry: (workers: number) => Promise<CompletedProbeWorker>,
) {
  const receipt = payload(commit.output, 'PROBE_ENTITY_FRAME_COMMITTED');
  const frames = [...recorded, commit.output]
    .flatMap(output => payload<{ height: number; eventCount: number }[]>(output, 'PROBE_LIVE_FRAME_EVIDENCE'));
  const head = commit.state.walHeight;
  assert.deepEqual(frames.map(frame => frame.height), Array.from(
    { length: head - checkpoint }, (_, index) => checkpoint + index + 1,
  ));
  assert((frames.at(-1)?.eventCount ?? 0) > 0, 'Expected signed reserve-credit frame events');
  const replayWorkers = [1, 4];
  for (const workers of replayWorkers) {
    const replay = await retry(workers);
    assert.deepEqual(replay.state, commit.state);
    assert.deepEqual(payload(replay.output, 'PROBE_ENTITY_FRAME_COMMITTED'), receipt);
    assert.deepEqual(payload(replay.output, 'PROBE_REPLAY'), { checkpoint, head });
    assert.deepEqual(payload(replay.output, 'PROBE_REPLAYED_FRAME_EVIDENCE'), frames);
  }
  return { receipt, credited: commit.state, replayWorkers, frames };
}

export async function pump(env: RuntimeReplica, config: ProbeConfig, label: string, ready: () => boolean, poll?: () => Promise<void>) {
  for (let attempt = 0; attempt < 125; attempt++) {
    if (ready()) return;
    if (poll) await poll();
    await processRuntime(env);
    await Bun.sleep(40);
  }
  throw Error(`Waiting for ${label}: ${JSON.stringify(snapshot(env, config))}`);
}

async function authenticatePage(env: RuntimeReplica, config: ProbeConfig, provider: JsonRpcProvider, to: number) {
  const entity = readEntity(env, config);
  const watcherReplica = env.state.jReplicas.get(config.jurisdiction.name)!;
  const depositoryAddress = watcherReplica.contracts!.depository!.toLowerCase();
  const entityProviderAddress = watcherReplica.contracts!.entityProvider!.toLowerCase();
  const tokenByAddress = new Map((watcherReplica.tokenRegistry ?? []).filter(token => token.tokenType === 0)
    .map(token => [token.address.toLowerCase(), { tokenId: token.tokenId, address: token.address.toLowerCase() }]));
  const height = entity.jHistory?.contiguousThroughHeight ?? entity.state.lastFinalizedJHeight;
  const hash = getValidatorJExpectedBlockHash(entity.state, entity.jHistory, height);
  assert(hash && height < to, `Invalid authenticated page ${height}..${to}`);
  const parent = { height, hash, finalized: height === entity.state.lastFinalizedJHeight };
  const receiptRange = await readAuthenticatedReceiptRange((method, params) => provider.send(method, [...params]),
    height + 1, to, [depositoryAddress, entityProviderAddress, ...tokenByAddress.keys()], { expectedParent: parent });
  const ingress = prepareAuthenticatedWatcherIngress(receiptRange, parent);
  const decoded = await decodeAuthenticatedWatcherEvents({ env, watcherReplica, logs: ingress.logs, depositoryAddress,
    entityProviderAddress, tokenByAddress, trackedOwners: buildTrackedExternalOwners(env),
    observedThroughHeight: to, observedTipBlockHash: ingress.tipBlockHash, observedHeadHeight: to, confirmationDepth: 0 });
  return { ...ingress, ...decoded, depositoryAddress };
}

function observationTransactions(env: RuntimeReplica, config: ProbeConfig, page: Awaited<ReturnType<typeof authenticatePage>>) {
  const grouped = new Map<number, JEvent[]>();
  for (const event of page.events) {
    if (!grouped.has(event.blockNumber)) grouped.set(event.blockNumber, []);
    grouped.get(event.blockNumber)!.push(event);
  }
  return [...grouped.entries()].flatMap(([blockNumber, events]) => [
    ...(page.authorityTxsByBlock.get(blockNumber) ?? []),
    ...(buildJEventObservationInput(env, events, { blockNumber, blockHash: events[0]!.blockHash!, adapterLabel: 'local-signature-pause',
      watcherDepositoryAddress: page.depositoryAddress, watcherChainId: config.jurisdiction.chainId })?.input.runtimeTxs ?? []),
  ]);
}

export async function persistPage(env: RuntimeReplica, config: ProbeConfig, provider: JsonRpcProvider, to: number) {
  const page = await authenticatePage(env, config, provider, to);
  const previous = env.state.height;
  const replica = readEntity(env, config);
  const tip = markLocalJAuthorityRuntimeTx({ type: 'observeJRange', data: { entityId: config.entityId, signerId: config.signer,
    jurisdictionRef: getJEventJurisdictionRef(replica.state.config.jurisdiction), scannedThroughHeight: to,
    tipBlockHash: page.tipBlockHash, headers: page.headers, blocks: [] } });
  enqueueRuntimeInput(env, { runtimeTxs: [...observationTransactions(env, config, page), tip], entityInputs: [] });
  await processRuntime(env);
  assert.equal(env.state.height, previous + 1);
  assert.equal(await getPersistedLatestHeight(env), env.state.height);
  assert.equal(readEntity(env, config).jHistory?.contiguousThroughHeight, to);
  const journal = await readPersistedFrameJournal(env, env.state.height);
  assert(journal, 'Observed range must have a persisted WAL journal');
  assert.equal(journal.runtimeInput.entityInputs.length, 0);
  const observations = journal.runtimeInput.runtimeTxs.filter(tx => tx.type === 'observeJRange');
  assert(observations.some(tx => tx.data.tipBlockHash === page.tipBlockHash && tx.data.scannedThroughHeight === to &&
    tx.data.headers?.some(header => header.jHeight === to && header.jBlockHash === page.tipBlockHash)));
  if (to === config.depositBlock) {
    assert(observations.flatMap(tx => tx.data.blocks).some(block => block.jHeight === to &&
      block.events.some(event => event.type === 'ReserveUpdated' && event.transactionHash === config.depositTxHash)));
  }
  return page.tipBlockHash;
}

export function prepareOriginalPrefix(env: RuntimeReplica, config: ProbeConfig) {
  const replica = readEntity(env, config);
  const history = replica.jHistory;
  const end = config.depositBlock!;
  assert(history && history.contiguousThroughHeight > end);
  const tipBlockHash = history.blockHashes.get(end);
  assert(tipBlockHash && tipBlockHash === config.depositBlockHash);
  const original = recordValidatorJHistory(undefined, { jurisdictionRef: history.jurisdictionRef,
    scannedThroughHeight: end, tipBlockHash, headers: [...history.blockHashes].filter(([height]) => height <= end)
      .map(([jHeight, jBlockHash]) => ({ jHeight, jBlockHash })),
    blocks: [...history.eventBlocks.values()].filter(block => block.jHeight <= end) }, replica.state);
  const attestation = buildLocalJPrefixAttestation(env, replica, original);
  assert(attestation && attestation.scannedThroughHeight === end);
  return { entityId: config.entityId, signerId: config.signer,
    jPrefixAttestations: new Map([[config.signer, attestation]]) };
}

function captureFrameEvidence(env: RuntimeReplica, config: ProbeConfig, effectLogs?: readonly FrameLogEntry[]) {
  const { height } = env.state;
  const capture = finishRuntimeParityEvidence(env);
  return {
    height,
    runtimeRoot: computeCanonicalStateHashFromEnv(env),
    entityRoots: computeCanonicalEntityHashesFromEnv(env),
    accountRoot: readEntity(env, config).state.accounts.rootHash(),
    ...buildHltEntityFrameEventEvidenceFromEvents(height, capture.entityFrameEvents),
    ...buildHltEntityEffectEvidence(height, effectLogs ?? capture.entityEffectLogs),
  };
}

async function addWalEvidence(env: RuntimeReplica, evidence: ReturnType<typeof captureFrameEvidence>) {
  const frame = await readPersistedFrameJournal(env, evidence.height);
  assert(frame);
  if (frame.canonicalStateHash !== undefined) assert.equal(evidence.runtimeRoot, frame.canonicalStateHash);
  return { ...evidence, postStateHash: frame.postStateHash,
    replicaMetaDigest: frame.replicaMetaDigest, orderedOutboxDigest: frame.runtimeOutputsDigest };
}

export function observeLiveCommits(env: RuntimeReplica, config: ProbeConfig) {
  const frames: ReturnType<typeof captureFrameEvidence>[] = [];
  beginRuntimeParityEvidence(env);
  const unsubscribe = registerRuntimeFrameCommitCallback(env, ({ events }) => {
    frames.push(captureFrameEvidence(env, config, events));
    beginRuntimeParityEvidence(env);
  });
  return {
    read: () => Promise.all(frames.map(frame => addWalEvidence(env, frame))),
    close() {
      unsubscribe();
      discardRuntimeParityEvidence(env);
    },
  };
}

export async function replayCommitEvidence(source: RuntimeReplica, config: ProbeConfig) {
  const { checkpointHeight, frameProof } = config;
  assert(checkpointHeight && frameProof);
  const replay = await loadEnvFromStorageByReplay(config.runtimeId, null, checkpointHeight,
    { readOnly: true, borrowRuntimeWalFrom: source });
  assert(replay?.env.state.height === checkpointHeight);
  const { env } = replay;
  const frames = [];
  try {
    for (let height = checkpointHeight + 1; height <= source.state.height; height++) {
      const frame = await readPersistedFrameJournal(source, height);
      assert(frame);
      beginRuntimeParityEvidence(env);
      await replayRecoveryFrameJournals(env, [frame], { verify: true });
      frames.push(await addWalEvidence(source, captureFrameEvidence(env, config)));
    }
    assert.deepEqual(snapshot(env, config), snapshot(source, config));
    return frames;
  } finally {
    discardRuntimeParityEvidence(env);
    await closeRuntimeDb(env);
  }
}
