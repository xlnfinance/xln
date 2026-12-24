import { safeStringify } from '../../protocol/serialization';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { readGateSource } from './gate-child-process';
import { assertNativeWatchtowerEvidence, NATIVE_WATCHTOWER_FILES } from './native-watchtower-evidence';

type GateSource = ReturnType<typeof readGateSource>;
export const nativeTronArtifacts = [
  'graph.json',
  'economic.json',
  'runtime-import.json',
  'cross-network.json',
  'cross-swap.json',
  'same-j/preflight/same-j.json',
  'same-j/preflight/same-j-restore.json',
  NATIVE_WATCHTOWER_FILES.drill,
  NATIVE_WATCHTOWER_FILES.restore,
  'wallet-exit.json',
  'cross-exit.json',
] as const;

export const reserveNativeTronStand = (root: string): string => {
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(resolve(root), 'native-tron-preflight-'));
};

export const assertNativeTronSource = (expected: GateSource, current: GateSource): void => {
  if (expected.head !== current.head || expected.tree !== current.tree || expected.dirty !== current.dirty) {
    throw new Error('NATIVE_TRON_EVIDENCE_SOURCE_CHANGED');
  }
};

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

const manifestBytes = (stand: string, source: GateSource): string => {
  const root = realpathSync(stand);
  const artifacts = nativeTronArtifacts.map(path => {
    const file = join(root, path);
    if (realpathSync(file) !== file || !statSync(file).isFile()) throw new Error(`NATIVE_TRON_EVIDENCE_INVALID_FILE:${path}`);
    const bytes = readFileSync(file);
    if (!bytes.length) throw new Error(`NATIVE_TRON_EVIDENCE_EMPTY_FILE:${path}`);
    return { path, bytes: bytes.length, sha256: sha256(bytes) };
  });
  return safeStringify({
    schema: 'xln-native-tron-preflight-v1',
    run: basename(resolve(stand)),
    gitHead: source.head,
    gitTree: source.tree,
    releasePathsDirty: Boolean(source.dirty),
    artifacts,
  }, 2) + '\n';
};

export type NativeTronEvidence = { manifest: string; sha256: string };

export const sealNativeTronEvidence = (stand: string, output: string, source: GateSource): NativeTronEvidence => {
  assertNativeWatchtowerEvidence(realpathSync(stand), source.head);
  const bytes = manifestBytes(stand, source);
  // Publish only a fully written file, without replacing an earlier run's manifest.
  const temp = mkdtempSync(join(dirname(output), '.native-evidence-'));
  try {
    const staged = join(temp, 'manifest');
    writeFileSync(staged, bytes, { mode: 0o444 });
    linkSync(staged, output);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { manifest: output, sha256: sha256(bytes) };
};

export const verifyNativeTronEvidence = (stand: string, evidence: NativeTronEvidence, source: GateSource): void => {
  const stored = readFileSync(evidence.manifest);
  if (sha256(stored) !== evidence.sha256 || !stored.equals(Buffer.from(manifestBytes(stand, source)))) {
    throw new Error('NATIVE_TRON_EVIDENCE_MISMATCH');
  }
};
