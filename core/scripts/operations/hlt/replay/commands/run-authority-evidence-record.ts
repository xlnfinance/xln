#!/usr/bin/env bun

/**
 * Record the canonical transcript from the production TS H1: the one-chain
 * mixed load by default, or `--workload cross` for a cross-market fill.
 */

import { join } from 'node:path';

import { freshAuthorityEvidenceDir, runAuthorityEvidenceGate } from '../evidence/gate-support';
import { writeEvidenceBundleProvenance } from '../evidence/bundle';

// The work directory IS the portable evidence bundle: recording, closed hub
// WAL, mesh seed, smoke reports, and PROVENANCE.json. Default it under
// .logs/hlt-evidence/<utc-stamp> instead of a tmp dir so it survives reboots
// and can be archived as one folder.
if (!process.env['XLN_RSCORE_EVIDENCE_DIR']) {
  process.env['XLN_RSCORE_EVIDENCE_DIR'] = join(
    process.cwd(), '.logs', 'hlt-evidence', new Date().toISOString().replace(/[:.]/g, '-'),
  );
}
const cross = process.argv.includes('--workload') && process.argv.at(-1) === 'cross';
const workDir = freshAuthorityEvidenceDir('xln-runtime-replay-v1-');
const output = join(workDir, 'recording-manifest.json');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  XLN_HLT_ENGINE: 'ts',
  // A cross fill goes through custody, which only the full three-hub stand has.
  XLN_HLT_H1_ONLY: cross ? '0' : '1',
  XLN_HUB_COUNT: cross ? '3' : '1',
  XLN_HLT_PROFILE: 'medium',
  XLN_LOCAL_PROD_SMOKE_DIR: workDir,
  XLN_HLT_RECORDING_OUTPUT: output,
  XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE: cross ? 'cross' : 'mixed',
  // Parity evidence is a scaled production load: 130 sovereign Runtimes at
  // 1 payment + 1 swap action per user per second. This keeps the mixed
  // protocol path and production frame coalescing while fitting a laptop.
  // Twenty offers per Account stay below the 32-live-offer bound. A selective
  // one-input-per-frame transcript would prove parity on a shape the hub
  // never runs; the 110-frame gate is met by real economic frame cadence.
  XLN_HLT_USERS: process.env['XLN_HLT_USERS'] || (cross ? '2' : '130'),
  XLN_HLT_RATE_PER_USER: process.env['XLN_HLT_RATE_PER_USER'] || '1',
  XLN_HLT_DURATION_S: process.env['XLN_HLT_DURATION_S'] || '20',
  XLN_HLT_MIX: '1:1',
  XLN_HLT_HUBS: 'H1',
  XLN_HLT_MARKET_MAKERS: 'MM',
  XLN_HLT_AUTHORITY_EVIDENCE: '1',
  // Payment settlement follows the 20-second offered window. On a busy
  // laptop the Account ACK drain can take longer than the generic 20s smoke
  // timeout; the enclosing recorder still has its 180s wall budget.
  XLN_HLT_DELIVERY_TIMEOUT_MS: process.env['XLN_HLT_DELIVERY_TIMEOUT_MS'] || '90000',
  XLN_STORAGE_MATERIALIZE_PERIOD_FRAMES: '100',
  XLN_STORAGE_CANONICAL_HASH_PERIOD_FRAMES: '1',
  XLN_RUNTIME_MIN_FRAME_DELAY_MS: '0',
  XLN_MM_CROSS_J: cross ? '1' : '0',
  MARKET_MAKER_STEADY_QUOTES_ENABLED: '0',
  // Eight token pairs fill at once: one fill is below the frame minimum of a recording.
  ...(cross ? { XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SWAPS: '8' } : {}),
  XLN_LOCAL_PROD_SMOKE_POST_BOOTSTRAP_STABILITY_MS: '0',
  XLN_LOCAL_PROD_SMOKE_ASSERT_MM_INFO: '0',
};
for (const key of [
  'XLN_HLT_ECONOMIC_GATE_DIR', 'XLN_HLT_ECONOMIC_GATE_READY', 'XLN_HLT_ECONOMIC_GATE_START',
  'XLN_HUB_RSCORE_AUTHORITY_H1', 'XLN_RSCORE_AUTHORITY',
  'XLN_RSCORE_AUTHORITY_IMPORT', 'XLN_RSCORE_AUTHORITY_RECORD',
  'XLN_RSCORE_AUTHORITY_REPLAY', 'XLN_RSCORE_AUTHORITY_RUNTIME_ID',
] as const) delete env[key];

const startedAt = new Date().toISOString();
runAuthorityEvidenceGate({
  label: 'HLT_RUNTIME_REPLAY_V2_RECORD_GATE',
  script: 'core/scripts/operations/hlt/build-chains.ts',
  env,
});
writeEvidenceBundleProvenance({
  bundleDir: workDir,
  recordingPath: output,
  startedAt,
  knobs: {
    users: env['XLN_HLT_USERS'] ?? '',
    ratePerUser: env['XLN_HLT_RATE_PER_USER'] ?? '',
    durationSeconds: env['XLN_HLT_DURATION_S'] ?? '',
    mix: env['XLN_HLT_MIX'] ?? '',
    profile: env['XLN_HLT_PROFILE'] ?? '',
    swapLoadMode: env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'] ?? '',
    materializePeriodFrames: env['XLN_STORAGE_MATERIALIZE_PERIOD_FRAMES'] ?? '',
  },
});
console.log(`HLT_RUNTIME_REPLAY_V2 path=${output}`);
