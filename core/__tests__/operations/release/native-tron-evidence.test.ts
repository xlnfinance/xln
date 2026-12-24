import { safeStringify } from '../../../protocol/serialization';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanupTestArtifactsBeforeRun } from '../../../scripts/e2e/harness/test-artifact-cleanup';
import { nativeTronManifestPath, parseMainnetPreflightArgs } from '../../../scripts/release/run-mainnet-preflight-gate';
import { buildWatchtowerEvidence, NATIVE_WATCHTOWER_FILES } from '../../../scripts/release/native-watchtower-evidence';
import {
  assertNativeTronSource, nativeTronArtifacts, reserveNativeTronStand, sealNativeTronEvidence, verifyNativeTronEvidence,
} from '../../../scripts/release/native-tron-evidence';

const source = { head: 'ab'.repeat(20), tree: 'cd'.repeat(20), dirty: '' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'native-evidence-test-'));
  roots.push(root);
  const stand = reserveNativeTronStand(root);
  for (const name of nativeTronArtifacts) {
    const file = join(stand, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, safeStringify({ fixture: name }));
  }
  for (const phase of ['drill', 'restore'] as const) {
    writeFileSync(join(stand, NATIVE_WATCHTOWER_FILES[phase]), safeStringify(buildWatchtowerEvidence({
      phase, gitHead: source.head, chainId: 2414086651, accountKey: `0x${'ab'.repeat(64)}`, lookupKey: `0x${'77'.repeat(32)}`,
      receipts: [{ txid: 'aa'.repeat(32), blockNumber: 40, energyUsageTotal: 1 }, { txid: 'bb'.repeat(32), blockNumber: 44, energyUsageTotal: 1 }],
      state: { nonce: 1n << 40n, disputeHash: `0x${'0'.repeat(64)}`, watchedReserve: 1000n, counterpartyReserve: 0n, collateral: 0n },
    })));
  }
  return { root, stand, output: join(root, 'manifest.json') };
};

test('native evidence pins eleven allowlisted artifacts to a fresh stand and a specific Git tree', () => {
  const { root, stand, output } = fixture();
  expect(reserveNativeTronStand(root)).not.toBe(stand);
  writeFileSync(join(stand, 'node.stdout.log'), 'private diagnostic');
  const evidence = sealNativeTronEvidence(stand, output, source);
  const bytes = readFileSync(output);
  expect(evidence.sha256).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
  const manifest = JSON.parse(bytes.toString());
  expect(manifest).toMatchObject({ gitHead: source.head, gitTree: source.tree, releasePathsDirty: false });
  expect(manifest.artifacts.map((a: { path: string }) => a.path)).toEqual([...nativeTronArtifacts]);
  expect(manifest.artifacts).toHaveLength(11);
  expect(nativeTronArtifacts).not.toContain('reveal-port.json');
  expect(bytes.toString()).not.toContain('node.stdout.log');
  expect(bytes.toString()).not.toContain('private diagnostic');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).not.toThrow();
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('EEXIST');
});

test('default preflight report and sealed native manifest survive watchtower and soak cleanup', () => {
  const { root, stand } = fixture();
  const report = join(root, parseMainnetPreflightArgs([]).outPath);
  mkdirSync(dirname(report), { recursive: true });
  const evidence = sealNativeTronEvidence(stand, nativeTronManifestPath(report, stand), source);
  writeFileSync(report, safeStringify({ nativeEvidence: evidence }));
  const env = {};
  for (const reason of ['watchtower-smoke', 'release-gate:ci']) {
    mkdirSync(join(root, '.logs/gates'), { recursive: true });
    const cleanup = cleanupTestArtifactsBeforeRun({ cwd: root, env, reason, argv: [] });
    expect(cleanup.removed).toContain('.logs/gates');
    verifyNativeTronEvidence(stand, evidence, source);
    expect(readFileSync(report, 'utf8')).toBe(safeStringify({ nativeEvidence: evidence }));
  }
});

test('changed source, artifact, manifest or stand cannot satisfy the pinned evidence', () => {
  const { stand, output } = fixture();
  const evidence = sealNativeTronEvidence(stand, output, source);
  for (const current of [{ ...source, head: 'ef'.repeat(20) }, { ...source, tree: 'ef'.repeat(20) }, { ...source, dirty: ' M core/foo.ts' }]) {
    expect(() => assertNativeTronSource(source, current)).toThrow('NATIVE_TRON_EVIDENCE_SOURCE_CHANGED');
    expect(() => verifyNativeTronEvidence(stand, evidence, current)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  }
  expect(() => verifyNativeTronEvidence(fixture().stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  const file = join(stand, 'economic.json');
  const original = readFileSync(file);
  writeFileSync(file, '{"stage":"changed"}');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  writeFileSync(file, original);
  chmodSync(output, 0o600);
  writeFileSync(output, '{}');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
});

test('a missing result or linked directory cannot add external files to native evidence', () => {
  const { root, stand, output } = fixture();
  const subdir = join(stand, 'same-j');
  rmSync(subdir, { recursive: true });
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow();
  const external = join(root, 'external');
  mkdirSync(join(external, 'preflight'), { recursive: true });
  writeFileSync(join(external, 'preflight/same-j.json'), '{}');
  symlinkSync(external, subdir, 'dir');
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_TRON_EVIDENCE_INVALID_FILE');
});

test('the manifest refuses watchtower evidence of another SHA or with extra fields', () => {
  const { stand, output } = fixture();
  const file = join(stand, NATIVE_WATCHTOWER_FILES.restore);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, safeStringify({ ...JSON.parse(original), gitHead: 'ef'.repeat(20) }));
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_WATCHTOWER_EVIDENCE_SHA:restore');
  writeFileSync(file, safeStringify({ ...JSON.parse(original), privateKey: 'x' }));
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_WATCHTOWER_EVIDENCE_KEYS');
  writeFileSync(file, original);
  expect(() => sealNativeTronEvidence(stand, output, source)).not.toThrow();
});
