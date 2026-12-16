/** Check one bound WAL independently with the single-worker TS and Rust replayers. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseDirectory } from './workspace';
import { safeParse } from '../../../../../protocol/serialization';
import { requireBoundaryRecord } from '../../../../../protocol/boundary-validation';
import { readHltHubRecordingManifest, writeHltHubRecording } from '../../../../../scripts/operations/hlt/replay/recording';
import { copyBoundAuthorityWal, assertHltAuthoritySourceBinding } from '../../../../../scripts/operations/hlt/replay/source-binding';
import { importOfflineCheckpointAccounts } from '../../../../../scripts/operations/hlt/replay/import/offline-account-import';
import { assertRuntimeHashesEqual, decodeRustParityReport, decodeTsRuntimeHashes } from '../../../../../scripts/operations/hlt/replay/evidence/rust-parity-report';

const { root, mode, frames } = caseDirectory('replay');
const work = join(root, 'replay');
const binary = process.argv[3];
assert(binary, 'Missing release binary');
const manifest = join(root, 'recording-manifest.json');
const artifact = readHltHubRecordingManifest(manifest);
assert.equal(artifact.source.workload, 'dispute-ack');
assert.equal(artifact.source.users, 2);
assert.equal(artifact.totals.runtimeFrames, frames);
assert.equal(artifact.tail.runtimeHeight, artifact.checkpoint.height + frames);
const seedFile = join(root, 'secrets/h1-runtime.seed');
const runtimeSeed = readFileSync(seedFile, 'utf8').trim();
const source = join(root, artifact.source.hubWalDir);
await assertHltAuthoritySourceBinding(artifact.source.binding, source, runtimeSeed);
const copy = async (name: string) => {
  const destination = join(work, name);
  await copyBoundAuthorityWal(source, destination, artifact.source.binding, runtimeSeed);
  return destination;
};
const run = (bin: string, args: string[], stage: string) => {
  const result = spawnSync(bin, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 120_000, maxBuffer: 32 * 1024 * 1024,
  });
  writeFileSync(join(work, stage + '.log'), result.stdout ?? '');
  if (result.error) throw result.error;
  assert.equal(result.status, 0, stage + ' failed, see ' + work);
  return result.stdout;
};
const tsPath = join(work, 'ts-w1.json');
run(process.execPath, ['--no-env-file', 'core/scripts/operations/hlt/replay/replay-hub-recording.ts',
  '--recording', manifest, '--wal', await copy('ts-wal'), '--output', tsPath,
  '--runtime-seed-file', seedFile, '--entity-signer-label', 'h1-hub', '--mode', 'max',
  '--ts-account-workers', '1', '--parity-evidence'], 'ts');
const read = (path: string) => requireBoundaryRecord(safeParse(readFileSync(path, 'utf8')), 'INVALID:' + path);
const ts = read(tsPath);
assert.equal(ts['accountAuthority'], 'typescript-workers:1');
assert.equal(ts['recordingManifestHash'], artifact.runtimeRecordingManifestHash);
assert.deepEqual(ts['recordingSourceBinding'], artifact.source.binding);
assert(Array.isArray(ts['trials']) && ts['trials'].length === 1);
const trial = requireBoundaryRecord(ts['trials'][0], 'DISPUTE_ACK_TRIAL');
assert(trial['frameVerified'] === true && trial['equivalent'] === true);
assert.equal(trial['frames'], artifact.totals.runtimeFrames);
assert.equal(trial['runtimeEntityInputs'], artifact.totals.runtimeEntityInputs);
assert.equal(trial['outboxEnvelopes'], artifact.totals.outboxEnvelopes);
assert.equal(trial['finalHeight'], artifact.tail.runtimeHeight);
assert.equal(trial['matchedEconomicSwaps'], 0);
const authority = requireBoundaryRecord(ts['authorityExpectations'], 'DISPUTE_ACK_AUTHORITY');
const scenario = read(join(root, 'scenario.json'));
assert.equal(scenario['mode'], mode);
assert.equal(scenario['baseHeight'], artifact.checkpoint.height);
assert.equal(scenario['observationHeight'], artifact.checkpoint.height + 1);
assert.equal(scenario['ackHeight'], artifact.tail.runtimeHeight);
assert(Array.isArray(authority['runtimeFrames']) && Array.isArray(scenario['frames']));
const verified = decodeTsRuntimeHashes(authority['runtimeFrames'], ts['runtimeFrameHashes']);
assertRuntimeHashesEqual(decodeTsRuntimeHashes(scenario['frames'], scenario['runtimeFrameHashes']), verified, 'ts-w1');
assert.equal(verified.length, frames);

const native = join(work, 'native.json');
const checkpoint = await importOfflineCheckpointAccounts(artifact.checkpoint, {
  binaryPath: binary, runtimeSeed, entitySignerLabel: 'h1-hub',
});
await copy('source-wal');
writeFileSync(join(work, 'mesh.seed'), readFileSync(join(root, artifact.source.meshSeedFile)), { mode: 0o600 });
writeHltHubRecording(native, {
  ...artifact, checkpoint,
  source: { ...artifact.source, hubWalDir: 'source-wal', meshSeedFile: 'mesh.seed' },
});
const output = run(binary, ['runtime-replay', '--wal', await copy('rust-wal'), '--recording', native,
  '--ts-parity-report', tsPath, '--recording-manifest-hash', artifact.runtimeRecordingManifestHash,
  '--runtime-seed-file', seedFile, '--runtime-signer-label', '1', '--entity-signer-labels', '["h1-hub"]',
  '--native-db', join(work, 'native-db'), '--workers', '1'], 'rust');
const line = output.trim().split('\n').at(-1);
assert(line);
writeFileSync(join(work, 'rust-w1.json'), line + '\n');
const rust = decodeRustParityReport(safeParse(line), 1);
assertRuntimeHashesEqual(verified, rust.verifiedFrames, 'rust-w1');
assert.equal(rust.frames, frames);
assert.equal(rust.matchedEconomicSwaps, 0);
assert.equal(rust.deliveredPayments, trial['deliveredPayments']);
assert.equal(rust.ingress, requireBoundaryRecord(ts['replayIngress'], 'DISPUTE_ACK_INGRESS')['accountInputs']);
assert.equal(rust.egress, artifact.totals.outboxEnvelopes);
for (const field of ['effectDigestsCompared', 'eventDigestsCompared', 'localContinuationsCompared',
  'outboxDigestsCompared', 'postStateHashesCompared', 'runtimeRootsCompared'] as const) {
  assert.equal(rust[field], field === 'runtimeRootsCompared' ? rust.frames + 1 : rust.frames, field);
}
await assertHltAuthoritySourceBinding(artifact.source.binding, source, runtimeSeed);
process.exit(0);
