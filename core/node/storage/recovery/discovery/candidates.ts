import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { decryptRuntimeRecoveryBundle } from '../bundle/crypto';
import { deriveSignerAddressSync } from '../../../../account/crypto';
import { normalizeRuntimeId } from '../bundle/seed-identity';
import { isRecord } from '../../../../support/boundary-guards';
import type { EncryptedRuntimeRecoveryBundleV1, RuntimeRecoveryBundleV1, TowerReceiptV1 } from '../bundle/types';
import type {
  RuntimeRecoveryCandidate,
  RuntimeRecoveryCandidateSource,
  RuntimeRecoveryCryptoPort,
} from './types';

/**
 * Turning ciphertext back into a restorable candidate.
 *
 * Every bundle is opened with the seed and then checked against the Runtime id
 * the seed itself derives. A tower or peer that hands back somebody else's
 * bundle is a contradiction: it is rejected loudly instead of being restored
 * into this identity.
 */

const isEncryptedRuntimeRecoveryBundle = (value: unknown): value is EncryptedRuntimeRecoveryBundleV1 => {
  if (!isRecord(value)) return false;
  return (
    value['version'] === 1 &&
    typeof value['runtimeId'] === 'string' &&
    typeof value['lookupKey'] === 'string' &&
    typeof value['bundleHash'] === 'string' &&
    typeof value['iv'] === 'string' &&
    typeof value['ciphertext'] === 'string'
  );
};

export const extractEncryptedRecoveryBundles = (
  payload: unknown,
  onInvalid?: (message: string) => void,
): EncryptedRuntimeRecoveryBundleV1[] => {
  if (isEncryptedRuntimeRecoveryBundle(payload)) return [payload];
  if (!isRecord(payload) || !Array.isArray(payload['bundles'])) {
    throw rejectFailure('RECOVERY_BACKUP_BUNDLES_INVALID');
  }
  const rawBundles: unknown[] = payload['bundles'];
  const valid = rawBundles.filter(isEncryptedRuntimeRecoveryBundle);
  if (valid.length === rawBundles.length) return valid;
  if (!onInvalid || valid.length === 0) {
    throw rejectFailure('RECOVERY_BACKUP_BUNDLE_INVALID');
  }
  for (let i = valid.length; i < rawBundles.length; i++) onInvalid('RECOVERY_BACKUP_BUNDLE_INVALID');
  return valid;
};

const getBundleReferenceHash = (bundle: RuntimeRecoveryBundleV1): string =>
  String(bundle.checkpointHash || bundle.baseCheckpointHash || '')
    .trim()
    .toLowerCase();

const sortRecoveryBundlesByTip = (left: RuntimeRecoveryBundleV1, right: RuntimeRecoveryBundleV1): number => {
  if (right.runtimeHeight !== left.runtimeHeight) return right.runtimeHeight - left.runtimeHeight;
  return right.createdAt - left.createdAt;
};

export const sortRecoveryCandidatesByTip = (
  left: RuntimeRecoveryCandidate,
  right: RuntimeRecoveryCandidate,
): number => {
  if (right.runtimeHeight !== left.runtimeHeight) return right.runtimeHeight - left.runtimeHeight;
  if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
  return (right.receipt?.sequence || 0) - (left.receipt?.sequence || 0);
};

export const requireRuntimeIdForSeed = (seed: string): string => {
  const normalizedSeed = String(seed || '').trim();
  if (!normalizedSeed) throw new Error('RECOVERY_RUNTIME_ID_INVALID');
  const runtimeId = normalizeRuntimeId(deriveSignerAddressSync(normalizedSeed, '1'));
  if (!runtimeId) throw new Error('RECOVERY_RUNTIME_ID_INVALID');
  return runtimeId;
};

type RuntimeRecoveryCandidateInput = {
  source: RuntimeRecoveryCandidateSource;
  sourceLabel: string;
  seed: string;
  expectedRuntimeId: string;
  expectedLookupKey?: string | undefined;
  encryptedBundles: EncryptedRuntimeRecoveryBundleV1[];
  crypto?: RuntimeRecoveryCryptoPort | undefined;
  towerUrl?: string | undefined;
  peerId?: string | undefined;
  receipt?: TowerReceiptV1 | undefined;
  onInvalid?: (message: string) => void;
};

const analyzeConnectedRecoveryBundles = (
  bundles: readonly RuntimeRecoveryBundleV1[],
): { metadataBundle: RuntimeRecoveryBundleV1; tipBundle: RuntimeRecoveryBundleV1; connected: RuntimeRecoveryBundleV1[] } => {
  const snapshots = bundles
    .filter(bundle => (bundle.kind ?? 'snapshot') === 'snapshot')
    .sort(sortRecoveryBundlesByTip);
  if (snapshots.length === 0) {
    throw new Error('RECOVERY_CANDIDATE_SNAPSHOT_MISSING');
  }
  const tails = bundles.filter(bundle => bundle.kind === 'journal_tail');
  const rootByBundle = new Map<RuntimeRecoveryBundleV1, RuntimeRecoveryBundleV1>();
  const frontier: RuntimeRecoveryBundleV1[] = [];
  for (const snapshot of snapshots) {
    rootByBundle.set(snapshot, snapshot);
    frontier.push(snapshot);
  }
  while (frontier.length > 0) {
    const parent = frontier.shift();
    if (!parent) break;
    const parentHash = parent.checkpointHash ? String(parent.checkpointHash).trim().toLowerCase() : '';
    if (!parentHash) continue;
    const rootSnapshot = rootByBundle.get(parent);
    if (!rootSnapshot) continue;
    for (const tail of tails) {
      if (rootByBundle.has(tail)) continue;
      if (
        tail.baseRuntimeHeight === parent.runtimeHeight &&
        tail.runtimeHeight > parent.runtimeHeight &&
        String(tail.baseCheckpointHash || '').trim().toLowerCase() === parentHash
      ) {
        rootByBundle.set(tail, rootSnapshot);
        frontier.push(tail);
      }
    }
  }
  const pairs = [...rootByBundle.entries()].map(([tipBundle, metadataBundle]) => ({ tipBundle, metadataBundle }));
  pairs.sort((left, right) => {
    const tipCmp = sortRecoveryBundlesByTip(left.tipBundle, right.tipBundle);
    return tipCmp !== 0 ? tipCmp : sortRecoveryBundlesByTip(left.metadataBundle, right.metadataBundle);
  });
  const best = pairs[0];
  if (!best) throw new Error('RECOVERY_CANDIDATE_SNAPSHOT_MISSING');
  // Preserve every snapshot and reachable tail in BFS order (snapshots first, then tails)
  // so restore.ts sees conflicting forks/equivocation without replaying a tail before its snapshot.
  const connected = [...rootByBundle.keys()];
  return { metadataBundle: best.metadataBundle, tipBundle: best.tipBundle, connected };
};

export const buildRuntimeRecoveryCandidate = async (
  input: RuntimeRecoveryCandidateInput,
): Promise<RuntimeRecoveryCandidate> => {
  if (input.encryptedBundles.length === 0) {
    throw new Error('RECOVERY_CANDIDATE_EMPTY');
  }
  const decrypt = input.crypto?.decryptRuntimeRecoveryBundle ?? decryptRuntimeRecoveryBundle;
  const decryptOptions = input.expectedLookupKey !== undefined
    ? { expectedLookupKey: input.expectedLookupKey }
    : undefined;
  const encryptedByDecoded = new Map<RuntimeRecoveryBundleV1, EncryptedRuntimeRecoveryBundleV1>();
  const rejected: unknown[] = [];
  for (const encrypted of input.encryptedBundles) {
    try {
      const bundle = decryptOptions === undefined
        ? await decrypt(encrypted, input.seed)
        : await decrypt(encrypted, input.seed, decryptOptions);
      const runtimeId = normalizeRuntimeId(bundle.runtimeId);
      if (!runtimeId || runtimeId !== input.expectedRuntimeId) {
        throw new Error(
          `RECOVERY_CANDIDATE_RUNTIME_ID_MISMATCH: expected=${input.expectedRuntimeId} ` +
            `actual=${String(bundle.runtimeId || 'none')}`,
        );
      }
      encryptedByDecoded.set(bundle, encrypted);
    } catch (error) {
      if (!input.onInvalid) throw error;
      rejected.push(error);
    }
  }
  if (encryptedByDecoded.size === 0) throw rejected[0];
  for (const error of rejected) input.onInvalid?.(error instanceof Error ? error.message : String(error));
  const { metadataBundle, tipBundle, connected } = analyzeConnectedRecoveryBundles([...encryptedByDecoded.keys()]);
  const encryptedConnected = connected
    .map(bundle => encryptedByDecoded.get(bundle))
    .filter((enc): enc is NonNullable<typeof enc> => enc !== undefined);
  const checkpointHash = getBundleReferenceHash(metadataBundle) || getBundleReferenceHash(tipBundle);
  const sourceKey = input.towerUrl || input.sourceLabel;
  const id = [
    input.source,
    sourceKey,
    tipBundle.runtimeHeight,
    tipBundle.createdAt,
    checkpointHash || encryptedConnected[0]?.bundleHash || 'no-hash',
  ].join(':');

  return {
    id,
    source: input.source,
    sourceLabel: input.sourceLabel,
    ...(input.towerUrl ? { towerUrl: input.towerUrl } : {}),
    ...(input.peerId ? { peerId: input.peerId } : {}),
    ...(input.receipt ? { receipt: input.receipt } : {}),
    encryptedBundles: encryptedConnected,
    bundles: connected,
    tipBundle,
    metadataBundle,
    runtimeId: input.expectedRuntimeId,
    runtimeHeight: tipBundle.runtimeHeight,
    createdAt: Math.max(tipBundle.createdAt, metadataBundle.createdAt),
    signerCount: metadataBundle.signers.length,
    checkpointHash,
    bundleCount: connected.length,
  };
};

/**
 * A backup file the person kept themselves. Same authentication as a tower
 * bundle: the file is only a transport, the seed is still the only key.
 */
export async function parseRuntimeRecoveryCandidateFile(
  seed: string,
  fileContents: string,
  options: { sourceLabel?: string | undefined; crypto?: RuntimeRecoveryCryptoPort | undefined } = {},
): Promise<RuntimeRecoveryCandidate> {
  const runtimeId = requireRuntimeIdForSeed(seed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContents) as unknown;
  } catch {
    throw new Error('RECOVERY_BACKUP_FILE_JSON_INVALID');
  }
  const encryptedBundles = extractEncryptedRecoveryBundles(parsed);
  if (encryptedBundles.length === 0) {
    throw new Error('RECOVERY_BACKUP_FILE_EMPTY');
  }
  return buildRuntimeRecoveryCandidate({
    source: 'file',
    sourceLabel: options.sourceLabel || 'Local backup file',
    seed,
    expectedRuntimeId: runtimeId,
    encryptedBundles,
    crypto: options.crypto,
  });
}
