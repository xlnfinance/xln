import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';
import type { readEvidence } from './evidence';
import { hashAuthorityWalTree } from '../../../../../scripts/operations/hlt/replay/source-binding';
import {
  readStorageHead, readStorageFrameRecord, readStorageFramePayloads,
} from '../../../../../node/storage/read/read';
import { assertFrameRecordLinked } from '../../../../../node/storage/recovery/verify';
import { buildRecoveryJournalFromStorageFrame } from '../../../../../node/storage/queries/history';
import type { PersistedFrameJournal, RuntimeDbLike, RuntimeFrame } from '../../../../../node/storage/types';
import { iterateKeys } from '../../../../../node/storage/database/level';
import { readBoundedEncodedValue } from '../../../../../node/storage/codec/bounded-value';
import {
  ZERO_FRAME_HASH, KEY_RUNTIME_MACHINE_LEAF, KEY_RUNTIME_MACHINE_BRANCH, keyRuntimeMachineTreePrefix, parseRuntimeMachineLeafKey,
} from '../../../../../node/storage/keys';
import { decodeRuntimeMachineGraphLeaves } from '../../../../../node/storage/wal/runtime-machine-graph';

// Native materialization commits only leaves. Reconstruct the radix tree with
// the TS checkpoint decoder, including the exact root, count and schema checks.
async function readNativeMachine(db: RuntimeDbLike, frame: RuntimeFrame) {
  if (!frame.runtimeMachineRoot || !frame.materializedState) throw new Error('CHECKPOINT_MISSING');
  const rows: Array<{ pathBytes: Buffer; valueBytes: Buffer }> = [];
  for await (const _key of iterateKeys(db, { prefix: keyRuntimeMachineTreePrefix(KEY_RUNTIME_MACHINE_BRANCH) })) {
    throw new Error('NATIVE_CHECKPOINT_UNEXPECTED_BRANCH');
  }
  for await (const key of iterateKeys(db, { prefix: keyRuntimeMachineTreePrefix(KEY_RUNTIME_MACHINE_LEAF) })) {
    const pathBytes = parseRuntimeMachineLeafKey(key).payload;
    const valueBytes = await readBoundedEncodedValue(db, key);
    if (!valueBytes) throw new Error('NATIVE_CHECKPOINT_LEAF_MISSING');
    rows.push({ pathBytes, valueBytes });
  }
  if (rows.length !== frame.runtimeMachineRoot.leafCount) throw new Error('NATIVE_CHECKPOINT_LEAF_COUNT');
  return decodeRuntimeMachineGraphLeaves(rows, frame.runtimeMachineRoot);
}

export type Progress = { phase: string; height: number };

type VerifyFrame = (frame: RuntimeFrame, hash: string, journal: PersistedFrameJournal) => Promise<void>;

type Anchor = Readonly<{ height: number; runtimeFrameHash: string }>;

async function scan(
  db: RuntimeDbLike, expected: Anchor, progress: Progress, verify: VerifyFrame, start?: Anchor,
) {
  progress.phase = 'head';
  const head = await readStorageHead(db);
  if (!head || head.latestHeight < expected.height || (!start && head.latestHeight !== expected.height) ||
      head.latestMaterializedHeight < 1 || head.latestMaterializedHeight > head.latestHeight) {
    throw new Error('NATIVE_HEAD_MISMATCH');
  }
  let parent = ZERO_FRAME_HASH;
  if (start) {
    const common = await readStorageFrameRecord(db, start.height);
    if (!common || common.height !== start.height || assertFrameRecordLinked(common, null) !== start.runtimeFrameHash) {
      throw new Error('NATIVE_WAL_RESTART_FORK');
    }
    parent = start.runtimeFrameHash;
  }
  let inputs = 0;
  let outputs = 0;
  let contexts = 0;
  let canonical = 0;
  const materialized: number[] = [];
  for (let height = (start?.height ?? 0) + 1; height <= expected.height; height++) {
    progress.height = height;
    progress.phase = 'frame-chain';
    const frame = await readStorageFrameRecord(db, height);
    if (!frame || frame.height !== height) throw new Error('NATIVE_FRAME_MISSING');
    parent = assertFrameRecordLinked(frame, parent);
    if (frame.materializedState !== Boolean(frame.runtimeMachineRoot) ||
        Boolean(frame.canonicalStateHash) !== Boolean(frame.canonicalEntityHashes) ||
        (frame.materializedState && !frame.canonicalStateHash)) throw new Error('NATIVE_FRAME_ROOTS');
    progress.phase = 'contexts-outbox';
    const payloads = await readStorageFramePayloads(db, frame, { includeRuntimeMachine: false });
    if (frame.materializedState) materialized.push(height);
    // Only the latest checkpoint still has leaves on disk. Rebuild and check
    // every earlier root from the replayed machine at its exact Runtime height.
    if (height === head.latestMaterializedHeight) {
      progress.phase = 'native-tree';
      payloads.runtimeMachine = await readNativeMachine(db, frame);
    }
    const journal = buildRecoveryJournalFromStorageFrame(frame, payloads);
    inputs += journal.runtimeInput.entityInputs.length;
    outputs += journal.runtimeOutputCount;
    contexts += journal.entityContexts.size;
    if (frame.canonicalStateHash) canonical++;
    progress.phase = 'transition';
    await verify(frame, parent, journal);
  }
  if (head.latestMaterializedHeight > (start?.height ?? 0) &&
      head.latestMaterializedHeight <= expected.height && materialized.at(-1) !== head.latestMaterializedHeight) {
    throw new Error('NATIVE_CHECKPOINT_HEAD');
  }
  if (parent !== expected.runtimeFrameHash) throw new Error('NATIVE_WAL_ENDPOINT_MISMATCH');
  return {
    height: expected.height, runtimeFrameHash: parent, inputs, outputs, contexts, canonical, materialized,
    storageHeight: head.latestHeight,
  };
}

// Opening LevelDB can change LOG/CURRENT/MANIFEST even without a put().
async function scanCopy(source: string, expected: Anchor, progress: Progress, verify: VerifyFrame, start?: Anchor) {
  progress.phase = 'wal-copy';
  if (await realpath(source) !== source) throw new Error('NATIVE_WAL_SYMLINK');
  const walTreeHash = await hashAuthorityWalTree(source);
  const temporary = await mkdtemp(join(tmpdir(), 'xln-reverse-parity-'));
  try {
    const path = join(temporary, 'db');
    await cp(source, path, { recursive: true, force: false, errorOnExist: true });
    if (await hashAuthorityWalTree(path) !== walTreeHash) throw new Error('NATIVE_WAL_COPY_CHANGED');
    const db = new Level<Buffer, Buffer>(path, {
      keyEncoding: 'buffer', valueEncoding: 'buffer', createIfMissing: false,
    });
    try {
      await db.open();
      const result = await scan(db, expected, progress, verify, start);
      if (await hashAuthorityWalTree(source) !== walTreeHash) throw new Error('NATIVE_WAL_SOURCE_CHANGED');
      return { ...result, walTreeHash };
    } finally {
      await db.close();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

// A probe must cover the sole WAL exactly. A restarted run crosses from the
// saved prefix to the reconnected WAL at the common frame hash.
export async function scanNativeWal(
  workDir: string, proof: ReturnType<typeof readEvidence>, progress: Progress, verify: VerifyFrame,
) {
  const source = join(workDir, 'prod-mesh/h1/rscore-native');
  if (proof.mode === 'probe') return scanCopy(source, proof, progress, verify);
  const first = await scanCopy(join(workDir, 'hlt-rust-wal-before-restart'), proof.restart, progress, verify);
  const last = await scanCopy(source, proof, progress, verify, proof.restart);
  return {
    height: last.height, runtimeFrameHash: last.runtimeFrameHash, restartHeight: first.height,
    afterRestartFrames: last.height - first.height, storageHeight: last.storageHeight,
    inputs: first.inputs + last.inputs, outputs: first.outputs + last.outputs,
    contexts: first.contexts + last.contexts, canonical: first.canonical + last.canonical,
    materialized: [...first.materialized, ...last.materialized],
    walTreeHash: first.walTreeHash, reconnectedWalTreeHash: last.walTreeHash,
  };
}
