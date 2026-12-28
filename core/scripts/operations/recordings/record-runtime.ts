#!/usr/bin/env bun

/**
 * One Runtime's journal becomes one recording: restore the first checkpoint, apply every
 * journalled frame through consensus, and keep the public graph after each.
 *
 * The database path is a module constant, so `record-stand.ts` starts one process per Runtime
 * with XLN_DB_PATH on a copy of its journal: opening LevelDB rewrites its own files.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildCanonicalEnvSnapshot } from '../../../node/storage/wal/snapshot';
import { closeInfraDb, closeRuntimeDb, loadEnvFromStorageByReplay, readPersistedFrameJournal, replayRecoveryFrameJournals } from '../../../runtime';
import { committedTrailFrame, serializeNetworkTrailV1, type NetworkTrailV1 } from '../../../scenarios/network-trail';
import { findStandRuntimes, registerStandSigners } from './stand-runtimes';

const [workDir, name, output] = process.argv.slice(2);
if (!workDir || !name || !output) throw new Error('Usage: record-runtime.ts <work-dir> <runtime> <output>');

const meshRootSeed = readFileSync(join(workDir, 'secrets', 'mesh-root.seed'), 'utf8').trim();
const runtime = findStandRuntimes(workDir, meshRootSeed).find((candidate) => candidate.name === name);
if (!runtime) throw new Error(`STAND_RUNTIME_UNKNOWN:${name}`);

const restored = await loadEnvFromStorageByReplay(runtime.runtimeId, runtime.seed, 1, {
  readOnly: true,
  prepareLocalSigners: (env) => registerStandSigners(env, runtime),
});
if (!restored) throw new Error(`STAND_RUNTIME_EMPTY:${name}`);
const { env } = restored;
env.quietRuntimeLogs = true;
const { runtimeId } = runtime;
const trail: NetworkTrailV1 = { version: 1, runtimeId, index: { runtimeId, frames: [] }, frames: {}, activity: [], cues: [] };
const startedAt = performance.now();
try {
  for (let height = env.state.height; height <= restored.latestHeight; height += 1) {
    const journal = await readPersistedFrameJournal(env, height);
    if (!journal) throw new Error(`STAND_RUNTIME_FRAME_MISSING:${name}:${height}`);
    if (height > env.state.height) {
      registerStandSigners(env, runtime);
      await replayRecoveryFrameJournals(env, [journal], { verify: true });
    }
    const snapshot = buildCanonicalEnvSnapshot(env, {
      runtimeInput: journal.runtimeInput, runtimeOutputs: [], description: '', logs: journal.logs,
      gossipProfiles: env.gossip.getProfiles(),
    });
    const { index, frame, activity } = committedTrailFrame(runtimeId, snapshot, journal.postStateHash);
    trail.index.frames.push(index);
    trail.frames[String(height)] = frame;
    trail.activity.push(...activity);
  }
} finally {
  await closeRuntimeDb(env);
  await closeInfraDb(env);
}
writeFileSync(output, serializeNetworkTrailV1(trail));
console.log(`RECORDED ${name} frames=${trail.index.frames.length} replayMs=${(performance.now() - startedAt).toFixed(0)}`);
process.exit(0);
