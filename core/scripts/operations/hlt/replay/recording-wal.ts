/** Hydrate a compact HLT manifest from its sole canonical Runtime WAL. */

import { Level } from 'level';

import { safeStringify } from '../../../../protocol/serialization';
import { decodeValidatedBuffer } from '../../../../node/storage/codec/codec';
import { validateStorageFrameRecordValue } from '../../../../node/storage/schema/authoritative-schema';
import { assertTypeScriptStorageFrame } from '../../../../node/storage/read/integrity/native-authority';
import { assertFrameRecordLinked } from '../../../../node/storage/recovery/verify';
import { validateRuntimeRecoveryBundle } from '../../../../node/storage/recovery/bundle';
import { buildRuntimeRecording } from '../../../../node/storage/recovery/bundle/recording';
import type {
  RuntimeRecording,
  RuntimeRecoveryBundleV1,
} from '../../../../node/storage/recovery/bundle/types';
import { buildRecoveryJournalFromStorageFrame } from '../../../../node/storage/queries/history';
import {
  readStorageFramePayloads,
  readStorageFrameRecord,
  readStorageHead,
} from '../../../../node/storage/read/read';
import type { PersistedFrameJournal, RuntimeDbLike } from '../../../../node/storage/types';
import { buildHltAuthorityEvidence } from './authority-evidence';
import {
  readHltHubRecordingManifest,
  type HltHubRecordingArtifact,
} from './recording';

export type HltHubRecording = Omit<HltHubRecordingArtifact, 'tail'> & Readonly<{
  tail: RuntimeRecoveryBundleV1;
  recording: RuntimeRecording;
  runtimeFrameHashes: readonly string[];
}>;

export const summarizeHltHubFrames = (
  frames: readonly PersistedFrameJournal[],
): HltHubRecordingArtifact['totals'] => frames.reduce((total, frame) => ({
  runtimeFrames: total.runtimeFrames + 1,
  runtimeEntityInputs: total.runtimeEntityInputs + frame.runtimeInput.entityInputs.length,
  outboxEnvelopes: total.outboxEnvelopes + frame.runtimeOutputCount,
}), { runtimeFrames: 0, runtimeEntityInputs: 0, outboxEnvelopes: 0 });

export const readHltWalFrames = async (
  db: RuntimeDbLike,
  checkpoint: Pick<HltHubRecordingArtifact['checkpoint'], 'height' | 'frameBytes' | 'rootHash' | 'leafCount'>,
  toHeight: number,
): Promise<{ frames: PersistedFrameJournal[]; runtimeFrameHashes: readonly string[] }> => {
  const head = await readStorageHead(db);
  if (!head || head.latestHeight < toHeight) {
    throw new Error(`HLT_HUB_RECORDING_WAL_HEAD:${String(head?.latestHeight ?? 'missing')}:${toHeight}`);
  }
  // The signed snapshot hash and the WAL frame hash have distinct domains.
  // Anchor the first tail link to the exact materialized frame imported by Rust.
  const base = decodeValidatedBuffer(Buffer.from(checkpoint.frameBytes.slice(2), 'hex'), validateStorageFrameRecordValue);
  assertTypeScriptStorageFrame(base);
  if (base.height !== checkpoint.height || !base.materializedState || !base.runtimeMachineRoot ||
      base.runtimeMachineRoot.rootHash !== checkpoint.rootHash ||
      base.runtimeMachineRoot.leafCount !== checkpoint.leafCount) {
    throw new Error(`HLT_HUB_RECORDING_CHECKPOINT_FRAME_MISMATCH:${checkpoint.height}`);
  }
  let previousHash = assertFrameRecordLinked(base, null);
  const frames: PersistedFrameJournal[] = [];
  const runtimeFrameHashes: string[] = [];
  for (let height = base.height + 1; height <= toHeight; height += 1) {
    const frame = await readStorageFrameRecord(db, height);
    if (!frame) throw new Error(`HLT_HUB_RECORDING_WAL_FRAME_MISSING:${height}`);
    // The recovery journal drops frameHash, prevFrameHash and the touch lists.
    previousHash = assertFrameRecordLinked(frame, previousHash);
    runtimeFrameHashes.push(previousHash);
    const payloads = await readStorageFramePayloads(db, frame, { includeRuntimeMachine: false });
    frames.push(buildRecoveryJournalFromStorageFrame(frame, payloads));
  }
  return { frames, runtimeFrameHashes };
};

export const loadHltHubRecording = async (
  recordingPath: string,
  walPath: string,
): Promise<HltHubRecording> => {
  const artifact = readHltHubRecordingManifest(recordingPath);
  const db = new Level<Buffer, Buffer>(walPath, {
    keyEncoding: 'buffer',
    valueEncoding: 'buffer',
    createIfMissing: false,
  });
  const { frames, runtimeFrameHashes } = await readHltWalFrames(db, artifact.checkpoint, artifact.tail.runtimeHeight)
    .finally(() => db.close());
  const totals = summarizeHltHubFrames(frames);
  if (runtimeFrameHashes.length !== totals.runtimeFrames || safeStringify(totals) !== safeStringify(artifact.totals)) {
    throw new Error('HLT_HUB_RECORDING_WAL_TOTALS_MISMATCH');
  }
  const authorityEvidence = buildHltAuthorityEvidence(frames);
  if (safeStringify(authorityEvidence) !== safeStringify(artifact.authorityEvidence)) {
    throw new Error('HLT_AUTHORITY_EVIDENCE_MISMATCH');
  }
  const tail = validateRuntimeRecoveryBundle({ ...artifact.tail, frames });
  const recording = buildRuntimeRecording([artifact.snapshot, tail], artifact.createdAt);
  if (recording.manifestHash !== artifact.runtimeRecordingManifestHash) {
    throw new Error(
      `HLT_RUNTIME_RECORDING_MANIFEST_HASH_MISMATCH:` +
      `${artifact.runtimeRecordingManifestHash}:${recording.manifestHash}`,
    );
  }
  return { ...artifact, tail, recording, runtimeFrameHashes };
};
