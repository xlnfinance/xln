import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';
import { decodeHankoEnvelope } from '../../core/hanko/codec.ts';

import {
  buildReleaseHanko,
  computeCodeSnapshotRoot,
  computeReleaseEnvelopeHash,
  createFoundationReleaseBoard,
  CURRENT_XLN_RELEASE_VERSION,
  isCanonicalFoundationBoard,
  signReleaseEnvelope,
  verifyReleaseAttestation,
  verifyReleaseManifestEntry,
  verifyReleaseManifestPolicy,
  verifyReleaseManifestSnapshotBinding,
  verifyReleaseSnapshot,
  type ReleaseEnvelope,
} from '../../frontend/src/lib/releases/release-signature.ts';
import { decodeReleaseManifest, decodeReleaseSnapshot } from '../../frontend/src/lib/releases/release-decode.ts';
import type { ReleaseManifest, ReleaseSnapshot } from '../../tools/release-snapshot/types.ts';
import { releaseSnapshotExclusion, resolveReleaseSnapshotDependency } from '../../tools/release-snapshot/collect.ts';
import { sourceDependencySpecifiers } from '../../tools/frozen-core/core.ts';
import { RELEASE_EDITORIAL_NOTICE, writeReleaseMarkdown } from '../../tools/release-snapshot/render.ts';

const ROOT = resolve(import.meta.dir, '../..');
const RELEASE_019 = JSON.parse(readFileSync(resolve(ROOT, 'docs/releases/data/0.1.31.json'), 'utf8')) as ReleaseSnapshot;
const MANIFEST = JSON.parse(readFileSync(resolve(ROOT, 'docs/releases/manifest.json'), 'utf8')) as ReleaseManifest;
const MANIFEST_019 = MANIFEST.releases.find((release) => release.version === '0.1.31')!;

const PRIVATE_KEYS = [
  `0x${'01'.padStart(64, '0')}`,
  `0x${'02'.padStart(64, '0')}`,
  `0x${'03'.padStart(64, '0')}`,
];
const ADDRESSES = PRIVATE_KEYS.map((key) => ethers.computeAddress(new ethers.SigningKey(key).publicKey));
const ENVELOPE: ReleaseEnvelope = {
  version: '0.1.9',
  sourceCommit: '0123456789abcdef0123456789abcdef01234567',
  codeSnapshotRoot: `0x${'11'.repeat(32)}`,
  frozenCoreRoot: `0x${'22'.repeat(32)}`,
  generatedAt: '2026-07-11T00:00:00.000Z',
};

describe('Foundation release Hanko', () => {
  test('keeps every distributable package on the canonical release version', () => {
    const version = readFileSync(resolve(ROOT, 'VERSION'), 'utf8').trim();
    const packageVersion = (path: string): string =>
      (JSON.parse(readFileSync(resolve(ROOT, path), 'utf8')) as { version: string }).version;

    expect(packageVersion('package.json')).toBe(version);
    expect(packageVersion('frontend/package.json')).toBe(version);
    expect(packageVersion('packages/npm/xlnfinance/package.json')).toBe(version);
    expect(packageVersion('native/extension/manifest.json')).toBe(version);
    expect(CURRENT_XLN_RELEASE_VERSION).toBe(version);
  });

  test('produces an EntityRegistry-compatible 2-of-3 lazy entity proof', () => {
    const board = createFoundationReleaseBoard(ADDRESSES, 2);
    const attestation = signReleaseEnvelope(ENVELOPE, board, PRIVATE_KEYS);
    const decoded = decodeHankoEnvelope(attestation.hanko);

    expect(board.entityId).toBe(board.boardHash);
    expect(attestation.signerCount).toBe(2);
    expect(decoded.placeholders).toHaveLength(1);
    expect(verifyReleaseAttestation(attestation, board)).toBe(true);
  });

  test('rejects envelope and Hanko tampering', () => {
    const board = createFoundationReleaseBoard(ADDRESSES, 2);
    const attestation = signReleaseEnvelope(ENVELOPE, board, PRIVATE_KEYS);
    const hanko = attestation.hanko;
    // The encoding ends in signature padding, so overwriting the last byte with
    // zero reproduces the original bytes and tests nothing. Flip it instead.
    const lastByte = hanko.slice(-2);
    expect(lastByte).toBe('00');
    const flippedTail = `${hanko.slice(0, -2)}01`;
    expect(flippedTail).not.toBe(hanko);

    expect(verifyReleaseAttestation({ ...attestation, envelope: { ...ENVELOPE, version: '0.1.8' } }, board)).toBe(false);
    expect(verifyReleaseAttestation({ ...attestation, hanko: flippedTail }, board)).toBe(false);
    expect(verifyReleaseAttestation({ ...attestation, hanko: `${hanko}00` }, board)).toBe(false);
    const middle = hanko.slice(0, 200) + (hanko[200] === 'f' ? 'e' : 'f') + hanko.slice(201);
    expect(middle).not.toBe(hanko);
    expect(verifyReleaseAttestation({ ...attestation, hanko: middle }, board)).toBe(false);
    expect(verifyReleaseAttestation({ ...attestation, signerCount: attestation.signerCount + 1 }, board)).toBe(false);
    expect(verifyReleaseAttestation({ ...attestation, envelopeHash: `0x${'00'.repeat(32)}` }, board)).toBe(false);
  });

  test('hash and packed Hanko are deterministic for fixed inputs', () => {
    const board = createFoundationReleaseBoard(ADDRESSES, 2);
    const hash = computeReleaseEnvelopeHash(ENVELOPE);
    expect(buildReleaseHanko(hash, board, PRIVATE_KEYS)).toEqual(buildReleaseHanko(hash, board, PRIVATE_KEYS));
  });

  test('includes the canonical Bun lockfile in the signed code root', () => {
    expect(releaseSnapshotExclusion('bun.lock')).toBeNull();
    expect(releaseSnapshotExclusion('core/runtime.ts')).toBeNull();
    expect(releaseSnapshotExclusion('brainvault/core.ts')).toBe('outside-release-scope');
    expect(releaseSnapshotExclusion('brainvault/experimental/benchmark.ts')).toBe('outside-release-scope');
    expect(releaseSnapshotExclusion('ui/src/App.tsx')).toBeNull();
    expect(releaseSnapshotExclusion('design/screenshots/ui/home.png')).toBe('outside-release-scope');
    const base = [{ path: 'core/runtime.ts', sha256: '11'.repeat(32) }];
    const withLock = [...base, { path: 'bun.lock', sha256: '22'.repeat(32) }];
    const changedLock = [...base, { path: 'bun.lock', sha256: '33'.repeat(32) }];
    expect(computeCodeSnapshotRoot(withLock)).not.toBe(computeCodeSnapshotRoot(base));
    expect(computeCodeSnapshotRoot(changedLock)).not.toBe(computeCodeSnapshotRoot(withLock));
  });

  test('resolves only repository-contained relative release dependencies', () => {
    const paths = new Set([
      'tools/shared.ts',
      'tools/release-snapshot/collect.ts',
      'tools/release-snapshot/explicit.ts',
      'tools/release-snapshot/feature/index.ts',
    ]);
    const resolveDependency = (specifier: string): string | null =>
      resolveReleaseSnapshotDependency('tools/release-snapshot/collect.ts', specifier, paths);

    expect(resolveDependency('./explicit')).toBe('tools/release-snapshot/explicit.ts');
    expect(resolveDependency('./explicit.ts')).toBe('tools/release-snapshot/explicit.ts');
    expect(resolveDependency('./explicit.js')).toBe('tools/release-snapshot/explicit.ts');
    expect(resolveDependency('./explicit.js?raw')).toBe('tools/release-snapshot/explicit.ts');
    expect(resolveDependency('./feature')).toBe('tools/release-snapshot/feature/index.ts');
    expect(resolveDependency('./feature/')).toBe('tools/release-snapshot/feature/index.ts');
    expect(resolveDependency('../shared')).toBe('tools/shared.ts');
    expect(resolveDependency('node:fs')).toBeNull();
    expect(resolveDependency('ethers')).toBeNull();
    expect(() => resolveDependency('../../../outside')).toThrow(
      'RELEASE_SNAPSHOT_DEPENDENCY_PATH_ESCAPE:tools/release-snapshot/collect.ts:../../../outside',
    );
    expect(sourceDependencySpecifiers('tests/fixture.ts', [
      `const importLine = "import { errorLog } from '../../../../stores/errorLogStore'";`,
      `import { actual } from './actual.js';`,
    ].join('\n'))).toEqual(['./actual.js']);
    expect(sourceDependencySpecifiers('jurisdictions/solidity/fixture.sol', [
      `pragma solidity ^0.8.0;`,
      `import { EntityRegistry } from './EntityRegistry.sol';`,
      `import './Depository.sol';`,
    ].join('\n'))).toEqual(['./EntityRegistry.sol', './Depository.sol']);
  });

  test('pins the checked-in Foundation board and rejects an attacker-owned 2-of-3 board', () => {
    const attackerBoard = createFoundationReleaseBoard(ADDRESSES, 2);
    const attackerAttestation = signReleaseEnvelope(ENVELOPE, attackerBoard, PRIVATE_KEYS);

    expect(isCanonicalFoundationBoard(attackerBoard)).toBe(false);
    expect(verifyReleaseAttestation(attackerAttestation)).toBe(false);
    expect(verifyReleaseAttestation(attackerAttestation, attackerBoard)).toBe(true);
    expect(verifyReleaseAttestation(RELEASE_019.attestation!)).toBe(true);

    const mismatchedEntity = structuredClone(RELEASE_019.attestation!);
    mismatchedEntity.board.entityId = `0x${'77'.repeat(32)}`;
    expect(verifyReleaseAttestation(mismatchedEntity)).toBe(false);
  });

  test('binds the signed envelope to snapshot claims and recomputes the file Merkle root', () => {
    expect(computeCodeSnapshotRoot(RELEASE_019.files)).toBe(RELEASE_019.repository.merkleRoot);
    expect(verifyReleaseSnapshot(RELEASE_019)).toBe(true);

    const mutations: Array<(snapshot: ReleaseSnapshot) => void> = [
      (snapshot) => { snapshot.release.version = '0.1.8'; },
      (snapshot) => { snapshot.release.tag = 'v9.9.9'; },
      (snapshot) => { snapshot.release.sourceCommit = 'f'.repeat(40); },
      (snapshot) => { snapshot.release.generatedAt = '2026-07-12T00:00:00.000Z'; },
      (snapshot) => { snapshot.repository.merkleRoot = `0x${'44'.repeat(32)}`; },
      (snapshot) => { snapshot.frozenCore!.rootHash = `0x${'55'.repeat(32)}`; },
      (snapshot) => { snapshot.files[0]!.sha256 = '66'.repeat(32); },
    ];
    for (const mutate of mutations) {
      const tampered = structuredClone(RELEASE_019);
      mutate(tampered);
      expect(verifyReleaseSnapshot(tampered)).toBe(false);
    }
  });

  test('requires canonical Hanko for every catalog release', () => {
    expect(CURRENT_XLN_RELEASE_VERSION).toBe(readFileSync(resolve(ROOT, 'VERSION'), 'utf8').trim());
    expect(verifyReleaseManifestPolicy(MANIFEST)).toBe(true);
    expect(verifyReleaseManifestEntry(MANIFEST_019)).toBe(true);
    expect(verifyReleaseManifestSnapshotBinding(MANIFEST_019, RELEASE_019)).toBe(true);
    expect(MANIFEST.releases.every((release) => release.attestation)).toBe(true);

    const unsignedSnapshot = structuredClone(RELEASE_019);
    delete unsignedSnapshot.attestation;
    expect(verifyReleaseSnapshot(unsignedSnapshot)).toBe(false);
    const unsignedManifest = structuredClone(MANIFEST_019);
    delete unsignedManifest.attestation;
    expect(verifyReleaseManifestEntry(unsignedManifest)).toBe(false);

    const rolledBack = structuredClone(MANIFEST);
    rolledBack.latest = '0.1.6';
    expect(verifyReleaseManifestPolicy(rolledBack)).toBe(false);
    const stripped = structuredClone(MANIFEST);
    stripped.releases = stripped.releases.filter((release) => release.version !== '0.1.31');
    stripped.latest = '0.1.6';
    expect(verifyReleaseManifestPolicy(stripped)).toBe(false);

    const mutations: Array<(entry: typeof MANIFEST_019) => void> = [
      (entry) => { entry.version = '0.1.8'; },
      (entry) => { entry.tag = 'release-0.1.31'; },
      (entry) => { entry.markdown = '/docs-catalog/releases/0.1.6.md'; },
      (entry) => { entry.snapshot = '/docs-catalog/releases/data/0.1.6.json'; },
      (entry) => { entry.sourceCommit = 'a'.repeat(40); },
      (entry) => { entry.generatedAt = '2026-07-12T00:00:00.000Z'; },
      (entry) => { entry.codeSnapshotRoot = `0x${'88'.repeat(32)}`; },
      (entry) => { entry.frozenCore!.rootHash = `0x${'99'.repeat(32)}`; },
    ];
    for (const mutate of mutations) {
      const tampered = structuredClone(MANIFEST_019);
      mutate(tampered);
      expect(verifyReleaseManifestEntry(tampered)).toBe(false);
      expect(verifyReleaseManifestSnapshotBinding(tampered, RELEASE_019)).toBe(false);
    }

    const manifestMetricTamper = structuredClone(MANIFEST_019);
    manifestMetricTamper.metrics.code += 1;
    expect(verifyReleaseManifestEntry(manifestMetricTamper)).toBe(true);
    expect(verifyReleaseManifestSnapshotBinding(manifestMetricTamper, RELEASE_019)).toBe(false);

    const manifestModuleTamper = structuredClone(MANIFEST_019);
    manifestModuleTamper.modules.runtime!.code += 1;
    expect(verifyReleaseManifestSnapshotBinding(manifestModuleTamper, RELEASE_019)).toBe(false);

    const snapshotMetricTamper = structuredClone(RELEASE_019);
    snapshotMetricTamper.repository.metrics.code += 1;
    snapshotMetricTamper.tree.metrics.code += 1;
    expect(verifyReleaseSnapshot(snapshotMetricTamper)).toBe(true);
    expect(verifyReleaseManifestSnapshotBinding(MANIFEST_019, snapshotMetricTamper)).toBe(false);

    const snapshotModuleTamper = structuredClone(RELEASE_019);
    snapshotModuleTamper.tree.children!.find((node) => node.path === 'runtime')!.metrics.code += 1;
    expect(verifyReleaseSnapshot(snapshotModuleTamper)).toBe(true);
    expect(verifyReleaseManifestSnapshotBinding(MANIFEST_019, snapshotModuleTamper)).toBe(false);
  });

  test('keeps every attested release snapshot bound to its manifest entry', () => {
    for (const entry of MANIFEST.releases) {
      const snapshot = JSON.parse(
        readFileSync(resolve(ROOT, `docs/releases/data/${entry.version}.json`), 'utf8'),
      ) as ReleaseSnapshot;

      expect(verifyReleaseSnapshot(snapshot)).toBe(true);
      expect(verifyReleaseManifestEntry(entry)).toBe(true);
      expect(verifyReleaseManifestSnapshotBinding(entry, snapshot)).toBe(true);
    }
  });

  test('the releases page reads and verifies the published files', () => {
    const page = decodeReleaseManifest(MANIFEST);
    expect(verifyReleaseManifestPolicy(page)).toBe(true);
    const latest = page.releases.find((entry) => entry.version === page.latest)!;
    expect(verifyReleaseManifestSnapshotBinding(latest, decodeReleaseSnapshot(RELEASE_019))).toBe(true);
  });

  test('labels mutable release notes outside the verified snapshot boundary', () => {
    const directory = mkdtempSync(join(tmpdir(), 'xln-release-notes-'));
    const markdownPath = join(directory, '0.1.9.md');
    try {
      expect(readFileSync(resolve(ROOT, 'docs/releases/0.1.31.md'), 'utf8')).toContain(RELEASE_EDITORIAL_NOTICE);
      const releasesView = readFileSync(resolve(ROOT, 'frontend/src/lib/components/Releases/ReleasesView.svelte'), 'utf8');
      expect(releasesView).toContain('Foundation code root verified');
      expect(releasesView).not.toContain('Foundation verified');

      writeReleaseMarkdown(markdownPath, RELEASE_019);
      const edited = readFileSync(markdownPath, 'utf8').replace('Release notes pending.', 'Editorial copy changed later.');
      writeFileSync(markdownPath, edited);
      writeReleaseMarkdown(markdownPath, RELEASE_019);

      const rendered = readFileSync(markdownPath, 'utf8');
      expect(rendered).toContain(RELEASE_EDITORIAL_NOTICE);
      expect(rendered.match(/release-editorial-notice:start/g)).toHaveLength(1);
      expect(rendered).toContain('Editorial copy changed later.');
      expect(rendered.indexOf(RELEASE_EDITORIAL_NOTICE)).toBeLessThan(rendered.indexOf('## Release Notes'));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('rejects replay below the current build when the newest signed release is removed', () => {
    const board = createFoundationReleaseBoard(ADDRESSES, 2);
    const release = (version: string, generatedAt: string) => {
      const envelope: ReleaseEnvelope = {
        version,
        sourceCommit: version === '0.1.10' ? 'a'.repeat(40) : '9'.repeat(40),
        codeSnapshotRoot: `0x${version === '0.1.10' ? 'aa' : '99'}`.padEnd(66, version === '0.1.10' ? 'a' : '9'),
        frozenCoreRoot: `0x${'55'.repeat(32)}`,
        generatedAt,
      };
      return {
        version,
        tag: `v${version}`,
        generatedAt,
        markdown: `/docs-catalog/releases/${version}.md`,
        snapshot: `/docs-catalog/releases/data/${version}.json`,
        sourceCommit: envelope.sourceCommit,
        metrics: { code: 1 },
        modules: { runtime: { code: 1 } },
        codeSnapshotRoot: envelope.codeSnapshotRoot,
        frozenCore: { rootHash: envelope.frozenCoreRoot },
        attestation: signReleaseEnvelope(envelope, board, PRIVATE_KEYS),
      };
    };
    const release019 = release('0.1.9', '2026-07-10T00:00:00.000Z');
    const release0110 = release('0.1.10', '2026-07-11T00:00:00.000Z');
    const current = { schemaVersion: 1, latest: '0.1.10', releases: [release0110, release019] } as const;
    expect(verifyReleaseManifestPolicy(current, board, '0.1.10')).toBe(true);
    expect(verifyReleaseManifestPolicy(
      { schemaVersion: 1, latest: '0.1.9', releases: [release019] },
      board,
      '0.1.10',
    )).toBe(false);
  });

  test('CLI verification rejects an explicitly supplied attacker board', () => {
    const directory = mkdtempSync(join(tmpdir(), 'xln-foundation-board-'));
    try {
      const boardPath = join(directory, 'attacker-board.json');
      writeFileSync(boardPath, JSON.stringify(createFoundationReleaseBoard(ADDRESSES, 2)));
      const result = Bun.spawnSync([
        process.execPath,
        resolve(ROOT, 'tools/foundation-release.ts'),
        'verify',
        `--board=${boardPath}`,
        `--snapshot=${resolve(ROOT, 'docs/releases/data/0.1.31.json')}`,
      ], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });

      expect(result.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(result.stderr)).toContain('FOUNDATION_RELEASE_BOARD_NOT_TRUSTED');

      const tamperedSnapshotPath = join(directory, 'tampered-snapshot.json');
      const tamperedSnapshot = structuredClone(RELEASE_019);
      tamperedSnapshot.release.sourceCommit = 'b'.repeat(40);
      writeFileSync(tamperedSnapshotPath, JSON.stringify(tamperedSnapshot));
      const tamperedResult = Bun.spawnSync([
        process.execPath,
        resolve(ROOT, 'tools/foundation-release.ts'),
        'verify',
        `--board=${resolve(ROOT, 'foundation-release-board.json')}`,
        `--snapshot=${tamperedSnapshotPath}`,
      ], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
      expect(tamperedResult.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(tamperedResult.stderr)).toContain('RELEASE_ATTESTATION_INVALID');

      const unsignedPath = join(directory, 'unsigned-snapshot.json');
      const unsignedSnapshot = structuredClone(RELEASE_019);
      delete unsignedSnapshot.attestation;
      writeFileSync(unsignedPath, JSON.stringify(unsignedSnapshot));
      const unsignedResult = Bun.spawnSync([
        process.execPath,
        resolve(ROOT, 'tools/foundation-release.ts'),
        'verify',
        `--board=${resolve(ROOT, 'foundation-release-board.json')}`,
        `--snapshot=${unsignedPath}`,
      ], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
      expect(unsignedResult.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(unsignedResult.stderr)).toContain('RELEASE_ATTESTATION_MISSING');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
