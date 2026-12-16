import { createHash } from 'node:crypto';
import { replayRecoveryFrameJournals } from '../../../../../runtime';
import { buildRuntimeCheckpointHeadPlan } from '../../../../../entity/consensus/certified-head-plan';
import {
  buildStorageLiveReplicaMetaCommitment, buildStorageReplicaMetaCommitmentFromCheckpointPlan,
} from '../../../../../node/storage/replica/replicas';
import { createEntityFrameHashFromStateRoot } from '../../../../../entity/consensus/frame';
import { getPrevFrameHash } from '../../../../../entity/consensus/frame/lineage';
import { accountAuthorityExecutionLedger } from '../../../../../entity/consensus/account/execution-stage';
import { computeCanonicalEntityHashesFromEnv } from '../../../../../node/storage/canonical-hash';
import type { PersistedFrameJournal, RuntimeFrame } from '../../../../../node/storage/types';
import { prepareRuntimeMachineGraphRows } from '../../../../../node/storage/wal/runtime-machine-graph';
import { buildStorageRuntimeMachineSnapshot } from '../../../../../node/storage/wal/snapshot';
import { configureCryptoPoolEntry } from '../../../../../protocol/crypto/crypto-pool';
import { readRuntimeEntityMetricStats } from '../../../../../runtime/observability/entity-metrics';
import {
  beginRuntimeParityEvidence, discardRuntimeParityEvidence, finishRuntimeParityEvidence,
} from '../../../../../runtime/observability/parity-evidence';
import { TsAccountWorkerAuthority } from '../../../../../runtime/workers/account';
import { buildHltEntityEffectEvidence } from '../../../../../scripts/operations/hlt/replay/entity-effect-evidence';
import {
  buildHltEntityFrameEventEvidenceFromEvents,
} from '../../../../../scripts/operations/hlt/replay/entity-frame-event-evidence';
import { readEvidence, verifyBilateral, type NativeWalMode } from './evidence';
import { observeTrades } from './economy';
import { nativeGenesis } from './genesis';
import { scanNativeWal, type Progress } from './wal';

type Session = ReturnType<typeof nativeGenesis>;
type Evidence = ReturnType<typeof readEvidence>;

function owner({ env, key }: Session) {
  const replica = env.state.eReplicas.get(key);
  if (!replica || env.state.eReplicas.size !== 1) throw new Error('NATIVE_WAL_H1_OWNER');
  return replica;
}

function verifyRoots({ env }: Session, frame: RuntimeFrame) {
  if (frame.runtimeMachineRoot) {
    const root = prepareRuntimeMachineGraphRows(buildStorageRuntimeMachineSnapshot(env)).root;
    if (root?.rootHash !== frame.runtimeMachineRoot.rootHash ||
        root.leafCount !== frame.runtimeMachineRoot.leafCount) throw new Error('NATIVE_WAL_MACHINE_ROOT');
  }
  if (frame.canonicalEntityHashes) {
    const actual = computeCanonicalEntityHashesFromEnv(env);
    if (actual.length !== frame.canonicalEntityHashes.length ||
        frame.canonicalEntityHashes.some((entry, i) => actual[i]?.entityId !== entry.entityId ||
          actual[i]?.hash !== entry.hash || actual[i]?.cellCount !== entry.cellCount)) {
      throw new Error('NATIVE_WAL_ENTITY_HASHES');
    }
  }
}

function verifyEconomy(session: Session, proof: Evidence, frame: RuntimeFrame, hash: string) {
  const { state } = owner(session);
  if (frame.height === proof.liveHeight &&
      (hash !== proof.liveFrameHash || state.accounts.rootHash() !== proof.accountsRoot)) {
    throw new Error('NATIVE_WAL_LIVE_HEAD');
  }
  const anchors = proof.mode === 'restart' ? [proof.restart, proof] : [proof];
  for (const anchor of anchors) {
    if (frame.height === anchor.height &&
        (hash !== anchor.runtimeFrameHash || state.accounts.rootHash() !== anchor.accountsRoot)) {
      throw new Error('NATIVE_WAL_RESTART_HEAD');
    }
  }
  const expected = frame.height === proof.baseline.height ? proof.baseline : proof.endpoint;
  if (frame.height !== expected.height && !anchors.some(anchor => frame.height === anchor.height)) return;
  const matched = readRuntimeEntityMetricStats(session.env, state.entityId).matchedSwaps;
  let trades = 0;
  for (const book of state.orderbookExt?.books.values() ?? []) trades += book.tradeCount;
  if ((frame.height === expected.height && frame.postStateHash !== expected.postStateHash) ||
      matched !== expected.matched || trades !== expected.trades) throw new Error('NATIVE_WAL_TRADE_COUNTERS');
}

async function transition(session: Session, frame: RuntimeFrame, journal: PersistedFrameJournal) {
  const { env } = session;
  let observed: string | undefined;
  beginRuntimeParityEvidence(env);
  try {
    // Production replay checks the exact contexts, ordered outbox, replica
    // metadata (including certified heads), post-state and canonical commitment.
    await replayRecoveryFrameJournals(env, [journal], {
      verify: true,
      onVerifiedFrame(_journal, _logs, actual) {
        if (observed || actual.height !== frame.height || actual.timestamp !== frame.timestamp ||
            actual.postStateHash !== frame.postStateHash || actual.runtimeOutputCount !== frame.runtimeOutputCount ||
            actual.runtimeOutputsDigest !== frame.runtimeOutputsDigest ||
            actual.canonicalStateHash !== frame.canonicalStateHash) throw new Error('NATIVE_WAL_COMMITMENT');
        // verifyRecoveryJournalFrame already validated this before invoking
        // the observer. Independently derive the TS bytes for our report.
        const computed = frame.materializedState
          ? buildStorageReplicaMetaCommitmentFromCheckpointPlan(env, buildRuntimeCheckpointHeadPlan(env))
          : buildStorageLiveReplicaMetaCommitment(env);
        if (computed.digest !== frame.replicaMetaDigest) throw new Error('NATIVE_WAL_REPLICA_META');
        observed = computed.digest;
      },
    });
    if (!observed || env.state.height !== frame.height) throw new Error('NATIVE_WAL_UNVERIFIED_FRAME');
    return { ...finishRuntimeParityEvidence(env), metadataDigest: observed };
  } finally {
    discardRuntimeParityEvidence(env);
  }
}

function observeReplay(session: Session, proof: Evidence, progress: Progress) {
  const trades = observeTrades(proof);
  const frames = createHash('sha256').update('xln.hlt.native-wal.frames.v1\0');
  const events = createHash('sha256').update('xln.hlt.native-wal.events.v1\0');
  const effects = createHash('sha256').update('xln.hlt.native-wal.effects.v1\0');
  const metadata = createHash('sha256').update('xln.hlt.native-wal.metadata.v1\0');
  let verified = 0;
  let eventCount = 0;
  let effectCount = 0;
  let entityFrames = 0;
  let previous = getPrevFrameHash(owner(session).state);

  async function verify(frame: RuntimeFrame, hash: string, journal: PersistedFrameJournal) {
    const capture = await transition(session, frame, journal);
    progress.phase = 'entity-lineage';
    const replica = owner(session);
    // Events are hashed inside each signed Entity frame. Verify every
    // intermediate link, including multiple commits at one Runtime height.
    for (const { entityId, signerId, link } of capture.entityFrames) {
      const body = link.frame;
      if (entityId !== replica.entityId || signerId !== replica.signerId ||
          body.height !== ++entityFrames || body.parentFrameHash !== previous) {
        throw new Error('NATIVE_WAL_ENTITY_LINEAGE');
      }
      previous = createEntityFrameHashFromStateRoot(
        previous, body.height, body.timestamp, body.txs, body.events, entityId,
        body.stateRoot, body.authorityRoot, body.entityContext, body.jPrefixCertificate,
      );
      if (previous !== body.hash) throw new Error('NATIVE_WAL_ENTITY_EVENTS');
      trades.record(frame.height, body.txs, 'trader');
    }
    if (replica.state.height !== entityFrames || getPrevFrameHash(replica.state) !== previous ||
        (entityFrames && replica.certifiedFrameHead?.frame.hash !== previous)) throw new Error('NATIVE_WAL_ENTITY_HEAD');
    progress.phase = 'checkpoints';
    verifyRoots(session, frame);
    verifyEconomy(session, proof, frame, hash);
    progress.phase = 'account-execution';
    for (const output of journal.runtimeOutputs ?? []) trades.record(frame.height, output.entityTxs ?? [], 'hub');
    trades.atHeight(frame.height, replica.state.accounts);
    const event = buildHltEntityFrameEventEvidenceFromEvents(frame.height, capture.entityFrameEvents);
    const effect = buildHltEntityEffectEvidence(frame.height, capture.entityEffectLogs);
    // transition() already compared the computed state and ordered outbox
    // with this record. Match the fixed-width native-replay transcript.
    frames.update(hash).update(frame.postStateHash).update(frame.runtimeOutputsDigest);
    events.update(event.orderedEventDigest);
    effects.update(effect.orderedEffectDigest);
    metadata.update(capture.metadataDigest);
    eventCount += event.eventCount;
    effectCount += effect.effectCount;
    verified++;
  }

  function summary() {
    if (verified !== proof.height || !entityFrames || !effectCount) throw new Error('NATIVE_WAL_INCOMPLETE');
    return {
      ...trades.summary(),
      matched: readRuntimeEntityMetricStats(session.env, proof.plan.hubEntityId).matchedSwaps - proof.baseline.matched,
      verified, metadataFrames: verified, entityFrames, entityHead: previous, eventCount, effectCount,
      frameSequenceDigest: '0x' + frames.digest('hex'),
      metadataDigest: '0x' + metadata.digest('hex'),
      entityEventDigest: '0x' + events.digest('hex'),
      entityEffectDigest: '0x' + effects.digest('hex'),
    };
  }
  return { verify, summary, offers: trades.offers };
}

export async function replayNativeWal(
  workDir: string, workers: number, progress: Progress, mode: NativeWalMode = 'restart',
) {
  progress.phase = 'evidence';
  const proof = readEvidence(workDir, mode);
  progress.phase = 'genesis';
  configureCryptoPoolEntry(new URL('../../../../../protocol/crypto/crypto-pool.ts', import.meta.url));
  const session = nativeGenesis(proof.genesisPath, proof.plan.hubEntityId);
  const { env } = session;
  const authority = new TsAccountWorkerAuthority(env, workers);
  env.accountAuthorityExecutionMode = 'cutover';
  env.accountAuthorityEntityStageProvider = authority.provider;
  try {
    const observer = observeReplay(session, proof, progress);
    const wal = await scanNativeWal(workDir, proof, progress, observer.verify);
    progress.phase = 'terminal';
    const accounts = owner(session).state.accounts;
    const accountsRoot = accounts.rootHash();
    if (wal.runtimeFrameHash !== proof.runtimeFrameHash || accountsRoot !== proof.accountsRoot ||
        env.state.height !== proof.height) throw new Error('NATIVE_WAL_TERMINAL');
    const heads = verifyBilateral(env, proof, wal.runtimeFrameHash, accountsRoot, observer.offers);
    const ledger = accountAuthorityExecutionLedger();
    const telemetry = await authority.telemetry();
    if (ledger.authoritativeOperations < 1 || ledger.typescriptApplyAccountInput !== 0 ||
        ledger.typescriptProposeAccountFrame !== 0 || telemetry.workers !== workers ||
        telemetry.perWorker.length !== workers || telemetry.perWorker.some(row => row.operations < 1)) {
      throw new Error('NATIVE_WAL_TS_WORKER_AUTHORITY');
    }
    return {
      ok: true, verify: true, workers, workerOps: ledger.authoritativeOperations,
      ...(proof.mode === 'probe' ? {
        proof: 'ts-probe-transitions', diagnosticOnly: true, releaseEvidence: false, offeredWindowMs: proof.offeredWindowMs,
      } : { proof: 'ts-transitions' }),
      ...wal, ...observer.summary(), ...heads, accounts: accounts.size, accountsRoot,
      users: proof.users,
    };
  } finally {
    await authority.close();
  }
}
