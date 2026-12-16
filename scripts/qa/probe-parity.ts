/** The caller owns an exclusive stand and a freshly stopped, synthetic probe. */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertNativeProbeParity } from '../../core/__tests__/fixtures/hlt/parity/native-wal/compare';
import { readEvidence } from '../../core/__tests__/fixtures/hlt/parity/native-wal/evidence';
import { deriveMeshChildSeed } from '../../core/node/orchestrator/mesh/mesh-seeds';
import { requireBoundaryRecord, requireString } from '../../core/protocol/boundary-validation';
import { safeStringify } from '../../core/protocol/serialization';
import { inheritedStandLock } from '../../tools/stand-lock';

const fixture = 'core/__tests__/fixtures/hlt/parity/native-wal/replay.ts';

function replay(cmd: string, args: string[], input: Buffer, report: string): unknown {
  const result = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 180_000 });
  // Never forward child errors or inputs containing the synthetic fixture.
  if (result.error || result.status !== 0) {
    throw new Error(`PROBE_REPLAY_FAILED:${report}:${result.error?.name ?? result.signal ?? result.status}`);
  }
  let row: unknown;
  try {
    row = JSON.parse(result.stdout);
  } catch {
    throw new Error(`PROBE_REPLAY_INVALID:${report}`);
  }
  writeFileSync(report, result.stdout, { flag: 'wx', mode: 0o600 });
  return row;
}

export function verifyProbe(workDir: string, binary: string, before: string, binaryHash: () => string): void {
  if (!inheritedStandLock()) throw new Error('HLT_PROBE_STAND_REQUIRED');
  const root = realpathSync(workDir);
  const { live, genesisPath } = readEvidence(root, 'probe');
  const env = requireBoundaryRecord(live['environment'], 'PROBE_ENV');
  const source = requireBoundaryRecord(env['provenance'], 'PROBE_SOURCE');
  const checkBinary = () => {
    if (source['rustBinarySha256'] !== before || binaryHash() !== before) throw new Error('PROBE_BINARY_CHANGED');
  };
  const genesis = requireBoundaryRecord(JSON.parse(readFileSync(genesisPath, 'utf8')), 'PROBE_GENESIS');
  const owners = genesis['entities'];
  if (!Array.isArray(owners) || owners.length !== 1) throw new Error('PROBE_H1');
  const label = requireString(requireBoundaryRecord(owners[0], 'PROBE_H1')['signerLabel'], 'PROBE_LABEL');
  const dir = join(root, 'parity');
  mkdirSync(dir);
  const ts: unknown[] = [];
  const rs: unknown[] = [];
  const seedPath = join(root, 'secrets/mesh-root.seed');
  if (realpathSync(seedPath) !== seedPath) throw new Error('PROBE_FIXTURE_PATH');
  const fixtureBytes = readFileSync(seedPath);
  try {
    const value = fixtureBytes.toString().trim();
    if (!value || /[\r\n\0]/.test(value)) throw new Error('PROBE_FIXTURE_REQUIRED');
    const runtime = Buffer.from(deriveMeshChildSeed(value, 'runtime:h1'));
    try {
      for (const w of ['1', '4', '8']) {
        console.log('HLT_PROBE_REPLAY', w);
        checkBinary();
        // Opening a native store can mutate it. Give each replay its own copy.
        const scratch = mkdtempSync(join(dir, 'replay-'));
        try {
          const copy = join(scratch, 'source');
          cpSync(join(root, 'prod-mesh/h1/rscore-native'), copy, { recursive: true });
          rs.push(replay(binary, [
            'native-replay', '--source-native-db', copy, '--replay-native-db', join(scratch, 'db'),
            '--runtime-seed-file', '/dev/stdin', '--genesis-config', genesisPath,
            '--runtime-signer-label', '1', '--entity-signer-label', label, '--workers', w,
          ], runtime, join(dir, `rs-${w}.json`)));
        } finally {
          rmSync(scratch, { recursive: true });
        }
        ts.push(replay(process.execPath, [
          '--no-env-file', fixture, '--probe', '--work-dir', root, '--workers', w,
        ], fixtureBytes, join(dir, `ts-${w}.json`)));
      }
      checkBinary();
    } finally {
      runtime.fill(0);
    }
  } finally {
    fixtureBytes.fill(0);
  }
  const parity = assertNativeProbeParity(ts, rs);
  const output = join(dir, 'parity.json');
  writeFileSync(output, safeStringify(parity, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log('HLT_PROBE_PARITY_OK', parity.verified, parity.matched, output);
}
