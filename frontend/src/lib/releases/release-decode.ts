import type {
  FoundationReleaseBoard,
  ReleaseAttestation,
  ReleaseSnapshotClaim,
} from './release-signature.ts';
import { requireFiniteNumber, requireString, requireUnknownRecord } from '../utils/boundary/index.ts';

/**
 * The release files hold more than the page shows. These decoders take the fields that the page
 * shows or verifies and ignore the rest: the signature checks decide whether a file is trusted.
 */
export type ReleaseMetrics = Record<string, number>;

export type ReleaseEntry = {
  version: string;
  tag: string;
  generatedAt: string;
  markdown: string;
  snapshot: string;
  sourceCommit: string;
  metrics: ReleaseMetrics;
  modules: Record<string, ReleaseMetrics>;
  codeSnapshotRoot: string;
  frozenCore: { rootHash: string };
  attestation: ReleaseAttestation;
};

export type ReleaseManifest = { schemaVersion: 1; latest: string; releases: ReleaseEntry[] };

const text = (record: Record<string, unknown>, key: string, code: string): string =>
  requireString(record[key], `${code}_${key}_INVALID`);

const list = (value: unknown, code: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`${code}_INVALID`);
  return value;
};

const decodeMetrics = (value: unknown, code: string): ReleaseMetrics => Object.fromEntries(
  Object.entries(requireUnknownRecord(value, `${code}_INVALID`))
    .map(([key, metric]) => [key, requireFiniteNumber(metric, `${code}_${key}_INVALID`)]),
);

const decodeFrozenCore = (value: unknown): { rootHash: string } =>
  ({ rootHash: text(requireUnknownRecord(value, 'RELEASE_FROZEN_CORE_INVALID'), 'rootHash', 'RELEASE_FROZEN_CORE') });

const decodeBoard = (value: unknown): FoundationReleaseBoard => {
  const code = 'RELEASE_BOARD';
  const board = requireUnknownRecord(value, `${code}_INVALID`);
  if (board['schemaVersion'] !== 1 || board['name'] !== 'xln Foundation'
    || board['providerCompatibility'] !== 'EntityProvider.HankoBytes.v1') throw new Error(`${code}_LITERAL_INVALID`);
  return {
    schemaVersion: board['schemaVersion'],
    name: board['name'],
    providerCompatibility: board['providerCompatibility'],
    threshold: requireFiniteNumber(board['threshold'], `${code}_threshold_INVALID`),
    members: list(board['members'], `${code}_members`).map((entry) => {
      const member = requireUnknownRecord(entry, `${code}_MEMBER_INVALID`);
      return {
        label: text(member, 'label', `${code}_MEMBER`),
        address: text(member, 'address', `${code}_MEMBER`),
        weight: requireFiniteNumber(member['weight'], `${code}_MEMBER_weight_INVALID`),
      };
    }),
    boardHash: text(board, 'boardHash', code),
    entityId: text(board, 'entityId', code),
  };
};

const decodeAttestation = (value: unknown): ReleaseAttestation => {
  const code = 'RELEASE_ATTESTATION';
  const record = requireUnknownRecord(value, `${code}_INVALID`);
  if (record['scheme'] !== 'xln-hanko-v1' || record['domain'] !== 'xln:foundation-release:v1'
    || record['verified'] !== true) throw new Error(`${code}_LITERAL_INVALID`);
  const envelope = requireUnknownRecord(record['envelope'], 'RELEASE_ENVELOPE_INVALID');
  return {
    scheme: record['scheme'],
    domain: record['domain'],
    envelope: {
      version: text(envelope, 'version', 'RELEASE_ENVELOPE'),
      sourceCommit: text(envelope, 'sourceCommit', 'RELEASE_ENVELOPE'),
      codeSnapshotRoot: text(envelope, 'codeSnapshotRoot', 'RELEASE_ENVELOPE'),
      frozenCoreRoot: text(envelope, 'frozenCoreRoot', 'RELEASE_ENVELOPE'),
      generatedAt: text(envelope, 'generatedAt', 'RELEASE_ENVELOPE'),
    },
    envelopeHash: text(record, 'envelopeHash', code),
    board: decodeBoard(record['board']),
    hanko: text(record, 'hanko', code),
    signerCount: requireFiniteNumber(record['signerCount'], `${code}_signerCount_INVALID`),
    verified: record['verified'],
  };
};

const decodeTree = (value: unknown): ReleaseSnapshotClaim['tree'] => {
  const record = requireUnknownRecord(value, 'RELEASE_TREE_INVALID');
  return {
    kind: text(record, 'kind', 'RELEASE_TREE'),
    path: text(record, 'path', 'RELEASE_TREE'),
    metrics: decodeMetrics(record['metrics'], 'RELEASE_TREE_METRICS'),
    ...(record['children'] === undefined ? {} : { children: list(record['children'], 'RELEASE_TREE_CHILDREN').map(decodeTree) }),
  };
};

export const decodeReleaseSnapshot = (value: unknown): ReleaseSnapshotClaim => {
  const record = requireUnknownRecord(value, 'RELEASE_SNAPSHOT_INVALID');
  const release = requireUnknownRecord(record['release'], 'RELEASE_SNAPSHOT_RELEASE_INVALID');
  const repository = requireUnknownRecord(record['repository'], 'RELEASE_SNAPSHOT_REPOSITORY_INVALID');
  return {
    release: {
      version: text(release, 'version', 'RELEASE_SNAPSHOT'),
      sourceCommit: text(release, 'sourceCommit', 'RELEASE_SNAPSHOT'),
      generatedAt: text(release, 'generatedAt', 'RELEASE_SNAPSHOT'),
      tag: text(release, 'tag', 'RELEASE_SNAPSHOT'),
    },
    repository: {
      merkleRoot: text(repository, 'merkleRoot', 'RELEASE_SNAPSHOT'),
      metrics: decodeMetrics(repository['metrics'], 'RELEASE_SNAPSHOT_METRICS'),
    },
    tree: decodeTree(record['tree']),
    files: list(record['files'], 'RELEASE_SNAPSHOT_FILES').map((entry) => {
      const file = requireUnknownRecord(entry, 'RELEASE_FILE_INVALID');
      return { path: text(file, 'path', 'RELEASE_FILE'), sha256: text(file, 'sha256', 'RELEASE_FILE') };
    }),
    frozenCore: decodeFrozenCore(record['frozenCore']),
    attestation: decodeAttestation(record['attestation']),
  };
};

const decodeReleaseEntry = (value: unknown): ReleaseEntry => {
  const code = 'RELEASE_MANIFEST';
  const record = requireUnknownRecord(value, `${code}_ENTRY_INVALID`);
  const modules = requireUnknownRecord(record['modules'], `${code}_MODULES_INVALID`);
  return {
    version: text(record, 'version', code),
    tag: text(record, 'tag', code),
    generatedAt: text(record, 'generatedAt', code),
    markdown: text(record, 'markdown', code),
    snapshot: text(record, 'snapshot', code),
    sourceCommit: text(record, 'sourceCommit', code),
    metrics: decodeMetrics(record['metrics'], `${code}_METRICS`),
    modules: Object.fromEntries(Object.entries(modules)
      .map(([name, metrics]) => [name, decodeMetrics(metrics, `${code}_MODULE_${name}`)])),
    codeSnapshotRoot: text(record, 'codeSnapshotRoot', code),
    frozenCore: decodeFrozenCore(record['frozenCore']),
    attestation: decodeAttestation(record['attestation']),
  };
};

export const decodeReleaseManifest = (value: unknown): ReleaseManifest => {
  const record = requireUnknownRecord(value, 'RELEASE_MANIFEST_INVALID');
  if (record['schemaVersion'] !== 1) throw new Error('RELEASE_MANIFEST_SCHEMA_INVALID');
  return {
    schemaVersion: record['schemaVersion'],
    latest: text(record, 'latest', 'RELEASE_MANIFEST'),
    releases: list(record['releases'], 'RELEASE_MANIFEST_RELEASES').map(decodeReleaseEntry),
  };
};
