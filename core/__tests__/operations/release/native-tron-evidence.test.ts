import { safeStringify } from '../../../protocol/serialization';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
  return { root, stand, output: join(root, 'manifest.json') };
};

test('native evidence pins seven allowlisted artifacts to a fresh stand and a specific Git tree', () => {
  const { root, stand, output } = fixture();
  expect(reserveNativeTronStand(root)).not.toBe(stand);
  writeFileSync(join(stand, 'node.stdout.log'), 'private diagnostic');
  const evidence = sealNativeTronEvidence(stand, output, source);
  const bytes = readFileSync(output);
  expect(evidence.sha256).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
  const manifest = JSON.parse(bytes.toString());
  expect(manifest).toMatchObject({ gitHead: source.head, gitTree: source.tree, releasePathsDirty: false });
  expect(manifest.artifacts.map((a: { path: string }) => a.path)).toEqual([...nativeTronArtifacts]);
  expect(manifest.artifacts).toHaveLength(7);
  expect(bytes.toString()).not.toContain('node.stdout.log');
  expect(bytes.toString()).not.toContain('private diagnostic');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).not.toThrow();
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('EEXIST');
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
