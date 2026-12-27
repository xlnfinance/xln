import { ethers } from 'ethers';
import {
  deriveSignerAddressSync,
  signAccountFrame,
  verifyAccountSignature,
} from '../../../../account/crypto';
import { encodeBinaryPayload } from '../../../../protocol/serialization/binary-codec';
import { requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { normalizeEntityRef } from '../../../../support/boundary-guards';
import { buildRuntimeRecoveryCheckpointSnapshot } from '../../wal/snapshot';
import type { RuntimeReplica } from '../../../../runtime/types';
import type {
  RuntimeRecoveryBundleV1,
  RuntimeRecoveryMetaV1,
  RuntimeRecoverySignerV1,
} from './types';
import type { PersistedFrameJournal } from '../../types';
import { requireRecoveryCheckpointFrame } from './checkpoint-frame';

/** It rises when a reset ends every state that a saved copy could go on from. */
export const RECOVERY_BUNDLE_VERSION = 3 as const;
const MAX_RECOVERY_JOURNAL_FRAMES = 10_000;
const RECOVERY_BUNDLE_SIGNATURE_DOMAIN = 'xln:runtime-recovery-bundle:v1';

type UnsignedRuntimeRecoveryBundleV1 = Omit<RuntimeRecoveryBundleV1, 'signature'>;

function assertRuntimeRecoveryBundleBoundary(
  value: unknown,
): asserts value is RuntimeRecoveryBundleV1 | UnsignedRuntimeRecoveryBundleV1 {
  const bundle = requireBoundaryRecord(value, 'RECOVERY_BUNDLE_INVALID');
  requireExactBoundaryKeys(
    bundle,
    ['version', 'runtimeId', 'runtimeHeight', 'runtimeTimestamp', 'createdAt', 'signers'],
    ['kind', 'checkpoint', 'checkpointHash', 'baseRuntimeHeight', 'baseCheckpointHash', 'frames', 'meta', 'signature'],
    'RECOVERY_BUNDLE_FIELDS_INVALID',
  );
  if (typeof bundle['version'] !== 'number' || typeof bundle['runtimeId'] !== 'string' ||
      typeof bundle['runtimeHeight'] !== 'number' || typeof bundle['runtimeTimestamp'] !== 'number' ||
      typeof bundle['createdAt'] !== 'number' || !Array.isArray(bundle['signers']) ||
      (bundle['kind'] !== undefined && bundle['kind'] !== 'snapshot' && bundle['kind'] !== 'journal_tail') ||
      (bundle['signature'] !== undefined && typeof bundle['signature'] !== 'string')) {
    throw new Error('RECOVERY_BUNDLE_INVALID');
  }
}

const assertRuntimeMachineBoundToRuntime = (
  machine: Record<string, unknown>,
  runtimeId: string,
  height: number,
  phase: 'pre' | 'post',
): void => {
  const machineRuntimeId = normalizeEntityRef(machine['runtimeId']);
  if (machineRuntimeId !== runtimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_JOURNAL_RUNTIME_ID_MISMATCH:height=${height}:phase=${phase}:` +
      `bundle=${runtimeId}:machine=${machineRuntimeId || 'missing'}`,
    );
  }
};

const normalizeSigner = (signer: RuntimeRecoverySignerV1): RuntimeRecoverySignerV1 => ({
  index: Math.max(0, Math.floor(Number(signer.index || 0))),
  ...(Number.isFinite(Number(signer.derivationIndex))
    ? { derivationIndex: Math.max(0, Math.floor(Number(signer.derivationIndex))) }
    : {}),
  address: String(signer.address || '').trim().toLowerCase(),
  name: String(signer.name || '').trim() || 'Signer',
  ...(signer.entityId ? { entityId: String(signer.entityId).trim().toLowerCase() } : {}),
  ...(signer.jurisdiction ? { jurisdiction: String(signer.jurisdiction).trim() } : {}),
});

const computeRuntimeRecoveryCheckpointHash = (checkpoint: Record<string, unknown>): string =>
  ethers.keccak256(encodeBinaryPayload(checkpoint));

export const computeRuntimeRecoveryBundleHash = (bundle: RuntimeRecoveryBundleV1): string =>
  ethers.keccak256(encodeBinaryPayload(bundle));

const computeRuntimeRecoveryBundleSignatureDigest = (
  bundle: RuntimeRecoveryBundleV1 | UnsignedRuntimeRecoveryBundleV1,
): string => {
  const { signature: _signature, ...unsigned } = bundle as RuntimeRecoveryBundleV1;
  return ethers.keccak256(encodeBinaryPayload({
    domain: RECOVERY_BUNDLE_SIGNATURE_DOMAIN,
    bundle: unsigned,
  }));
};

/** Only its keys are of use: the balances in it exist nowhere any more. */
export const isBundleBeforeReset = (bundle: unknown): boolean => {
  const version = requireBoundaryRecord(bundle, 'RECOVERY_BUNDLE_INVALID')['version'];
  return typeof version === 'number' && Number.isInteger(version) && version >= 1 && version < RECOVERY_BUNDLE_VERSION;
};

const normalizeAndValidateBundleFields = (
  bundle: unknown,
): UnsignedRuntimeRecoveryBundleV1 => {
  assertRuntimeRecoveryBundleBoundary(bundle);
  if (bundle.version !== RECOVERY_BUNDLE_VERSION) {
    throw new Error(`RECOVERY_BUNDLE_VERSION_UNSUPPORTED: ${String(bundle.version)}`);
  }
  const runtimeId = normalizeEntityRef(bundle.runtimeId);
  if (!/^0x[0-9a-f]{40}$/.test(runtimeId)) {
    throw new Error('RECOVERY_BUNDLE_RUNTIME_ID_REQUIRED');
  }
  if (bundle.signers.length === 0) {
    throw new Error('RECOVERY_BUNDLE_SIGNERS_REQUIRED');
  }
  const kind = bundle.kind ?? 'snapshot';
  const runtimeHeight = Math.max(0, Math.floor(Number(bundle.runtimeHeight || 0)));
  if (kind === 'snapshot') {
    const checkpoint = bundle.checkpoint;
    if (!checkpoint || typeof checkpoint !== 'object') {
      throw new Error('RECOVERY_BUNDLE_CHECKPOINT_REQUIRED');
    }
    const actualCheckpointHash = computeRuntimeRecoveryCheckpointHash(checkpoint);
    if (actualCheckpointHash !== bundle.checkpointHash) {
      throw new Error(
        `RECOVERY_BUNDLE_CHECKPOINT_HASH_MISMATCH: expected=${bundle.checkpointHash} actual=${actualCheckpointHash}`,
      );
    }
    const checkpointRuntimeId = normalizeEntityRef((checkpoint as Record<string, unknown>)['runtimeId']);
    if (checkpointRuntimeId && checkpointRuntimeId !== runtimeId) {
      throw new Error(
        `RECOVERY_BUNDLE_RUNTIME_ID_MISMATCH: bundle=${runtimeId} checkpoint=${checkpointRuntimeId}`,
      );
    }
    requireRecoveryCheckpointFrame(bundle);
  } else {
    const baseRuntimeHeight = Math.max(0, Math.floor(Number(bundle.baseRuntimeHeight || 0)));
    const baseCheckpointHash = String(bundle.baseCheckpointHash || '').trim().toLowerCase();
    if (baseRuntimeHeight <= 0 || !/^0x[0-9a-f]{64}$/.test(baseCheckpointHash)) {
      throw new Error('RECOVERY_BUNDLE_JOURNAL_BASE_INVALID');
    }
    if (runtimeHeight <= baseRuntimeHeight) {
      throw new Error(`RECOVERY_BUNDLE_JOURNAL_HEIGHT_INVALID: base=${baseRuntimeHeight} runtime=${runtimeHeight}`);
    }
    const frames = Array.isArray(bundle.frames) ? bundle.frames : [];
    if (frames.length <= 0 || frames.length > MAX_RECOVERY_JOURNAL_FRAMES) {
      throw new Error(`RECOVERY_BUNDLE_JOURNAL_FRAME_COUNT_INVALID:${frames.length}`);
    }
    let expectedHeight = baseRuntimeHeight + 1;
    for (const frame of frames) {
      if (!frame || typeof frame !== 'object') throw new Error('RECOVERY_BUNDLE_JOURNAL_FRAME_INVALID');
      if (Object.hasOwn(frame, 'runtimeStateHash')) {
        throw new Error('RECOVERY_BUNDLE_JOURNAL_RUNTIME_STATE_HASH_RETIRED');
      }
      const frameHeight = Math.max(0, Math.floor(Number(frame.height || 0)));
      if (frameHeight !== expectedHeight) {
        throw new Error(`RECOVERY_BUNDLE_JOURNAL_FRAME_GAP: expected=${expectedHeight} actual=${frameHeight}`);
      }
      // The runtime identity is derived from the locally trusted vault seed.
      // Even a correctly signed recovery tail must not make restore consume a
      // nested identity as authority: signing can faithfully preserve a local
      // persistence bug, while this binding keeps the trust root unambiguous.
      if (frame.runtimeMachine) {
        assertRuntimeMachineBoundToRuntime(frame.runtimeMachine, runtimeId, frameHeight, 'post');
      }
      if (frame.canonicalStateHash === undefined) {
        throw new Error(`RECOVERY_BUNDLE_JOURNAL_CANONICAL_STATE_HASH_REQUIRED:height=${frameHeight}`);
      }
      if (!/^0x[0-9a-f]{64}$/i.test(String(frame.canonicalStateHash))) {
        throw new Error(`RECOVERY_BUNDLE_JOURNAL_STATE_HASH_INVALID:height=${frameHeight}`);
      }
      if (!/^0x[0-9a-f]{64}$/i.test(String(frame.replicaMetaDigest || ''))) {
        throw new Error(`RECOVERY_BUNDLE_JOURNAL_REPLICA_META_DIGEST_REQUIRED:height=${frameHeight}`);
      }
      if (!/^0x[0-9a-f]{64}$/i.test(String(frame.postStateHash || ''))) {
        throw new Error(`RECOVERY_BUNDLE_JOURNAL_POST_STATE_HASH_REQUIRED:height=${frameHeight}`);
      }
      expectedHeight += 1;
    }
    if (frames.at(-1)?.height !== runtimeHeight) {
      throw new Error(`RECOVERY_BUNDLE_JOURNAL_TIP_MISMATCH: tip=${frames.at(-1)?.height ?? 0} runtime=${runtimeHeight}`);
    }
  }
  const { signature: _signature, ...unsigned } = bundle as RuntimeRecoveryBundleV1;
  return {
    ...unsigned,
    kind,
    runtimeId,
    runtimeHeight,
    signers: bundle.signers.map(normalizeSigner),
  };
};

export const validateRuntimeRecoveryBundle = (bundle: unknown): RuntimeRecoveryBundleV1 => {
  assertRuntimeRecoveryBundleBoundary(bundle);
  const unsigned = normalizeAndValidateBundleFields(bundle);
  if (!('signature' in bundle)) throw new Error('RECOVERY_BUNDLE_SIGNATURE_REQUIRED');
  const signature = String(bundle.signature || '').trim().toLowerCase();
  const digest = computeRuntimeRecoveryBundleSignatureDigest(unsigned);
  if (!verifyAccountSignature({ quietRuntimeLogs: true }, unsigned.runtimeId, digest, signature)) {
    throw new Error('RECOVERY_BUNDLE_SIGNATURE_INVALID');
  }
  return { ...unsigned, signature };
};

export const assertRuntimeRecoveryBundleAuthenticity = (
  bundle: unknown,
  runtimeSeed: string,
  expectedRuntimeId?: string | null,
): RuntimeRecoveryBundleV1 => {
  if (!runtimeSeed) throw new Error('RECOVERY_BUNDLE_TRUSTED_SEED_REQUIRED');
  const trustedRuntimeId = deriveSignerAddressSync(runtimeSeed, '1').toLowerCase();
  const requestedRuntimeId = normalizeEntityRef(expectedRuntimeId);
  if (requestedRuntimeId && requestedRuntimeId !== trustedRuntimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH:derived=${trustedRuntimeId}:requested=${requestedRuntimeId}`,
    );
  }
  const validated = validateRuntimeRecoveryBundle(bundle);
  if (validated.runtimeId !== trustedRuntimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH:derived=${trustedRuntimeId}:bundle=${validated.runtimeId}`,
    );
  }
  return validated;
};

const signRuntimeRecoveryBundle = (
  env: RuntimeReplica,
  bundle: UnsignedRuntimeRecoveryBundleV1,
): RuntimeRecoveryBundleV1 => {
  if (env.runtimeSeed === undefined || env.runtimeSeed === null || env.runtimeSeed === '') {
    throw new Error('RECOVERY_BUNDLE_TRUSTED_SEED_REQUIRED');
  }
  const unsigned = normalizeAndValidateBundleFields(bundle);
  const trustedRuntimeId = deriveSignerAddressSync(env.runtimeSeed, '1').toLowerCase();
  if (unsigned.runtimeId !== trustedRuntimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_RUNTIME_SIGNER_MISMATCH:derived=${trustedRuntimeId}:runtime=${unsigned.runtimeId}`,
    );
  }
  const signature = signAccountFrame(
    env,
    '1',
    computeRuntimeRecoveryBundleSignatureDigest(unsigned),
  );
  return validateRuntimeRecoveryBundle({ ...unsigned, signature });
};

export const buildRuntimeRecoveryBundle = (
  env: RuntimeReplica,
  options: {
    signers: RuntimeRecoverySignerV1[];
    meta?: RuntimeRecoveryMetaV1;
    createdAt?: number;
    kind?: 'snapshot' | 'journal_tail';
    baseCheckpoint?: { height: number; hash: string };
    frames?: PersistedFrameJournal[];
  },
): RuntimeRecoveryBundleV1 => {
  const runtimeId = normalizeEntityRef(env.runtimeId);
  if (!runtimeId) {
    throw new Error('RECOVERY_BUNDLE_RUNTIME_ID_REQUIRED');
  }
  const signers = options.signers.map(normalizeSigner);
  const base = {
    version: RECOVERY_BUNDLE_VERSION,
    kind: options.kind ?? 'snapshot',
    runtimeId,
    runtimeHeight: Math.max(0, Math.floor(Number(env.state.height || 0))),
    runtimeTimestamp: Math.max(0, Math.floor(Number(env.state.timestamp || 0))),
    createdAt: Math.max(0, Math.floor(Number(options.createdAt ?? Date.now()))),
    signers,
    ...(options.meta ? { meta: structuredClone(options.meta) } : {}),
  };

  if (base.kind === 'journal_tail') {
    return signRuntimeRecoveryBundle(env, {
      ...base,
      baseRuntimeHeight: Math.max(0, Math.floor(Number(options.baseCheckpoint?.height || 0))),
      baseCheckpointHash: String(options.baseCheckpoint?.hash || '').trim().toLowerCase(),
      frames: [...(options.frames || [])].map((frame) => structuredClone(frame)),
    });
  }

  // Portable projection contains only structured-clone-native values. Detach
  // it before signing so later Runtime frames cannot mutate a signed backup.
  const checkpoint = structuredClone(buildRuntimeRecoveryCheckpointSnapshot(env));
  return signRuntimeRecoveryBundle(env, {
    ...base,
    kind: 'snapshot',
    checkpoint,
    checkpointHash: computeRuntimeRecoveryCheckpointHash(checkpoint),
    frames: structuredClone(options.frames ?? []),
  });
};

export const buildRuntimeRecoveryCheckpointBundle = (
  env: RuntimeReplica,
  options: {
    checkpoint: Record<string, unknown>;
    frames: PersistedFrameJournal[];
    signers: RuntimeRecoverySignerV1[];
    meta?: RuntimeRecoveryMetaV1;
    createdAt?: number;
  },
): RuntimeRecoveryBundleV1 => {
  const runtimeId = normalizeEntityRef(env.runtimeId);
  const checkpoint = structuredClone(options.checkpoint);
  const checkpointRuntimeId = normalizeEntityRef(checkpoint['runtimeId']);
  if (!runtimeId || checkpointRuntimeId !== runtimeId) {
    throw new Error(
      `RECOVERY_BUNDLE_RUNTIME_ID_MISMATCH:bundle=${runtimeId || 'missing'}:` +
      `checkpoint=${checkpointRuntimeId || 'missing'}`,
    );
  }
  const runtimeHeight = Number(checkpoint['height']);
  const runtimeTimestamp = Number(checkpoint['timestamp']);
  if (
    !Number.isSafeInteger(runtimeHeight)
    || runtimeHeight < 0
    || runtimeHeight > Math.floor(Number(env.state.height || 0))
  ) {
    throw new Error(`RECOVERY_BUNDLE_CHECKPOINT_HEIGHT_INVALID:${String(checkpoint['height'])}`);
  }
  if (!Number.isSafeInteger(runtimeTimestamp) || runtimeTimestamp < 0) {
    throw new Error(`RECOVERY_BUNDLE_CHECKPOINT_TIMESTAMP_INVALID:${String(checkpoint['timestamp'])}`);
  }
  return signRuntimeRecoveryBundle(env, {
    version: RECOVERY_BUNDLE_VERSION,
    kind: 'snapshot',
    runtimeId,
    runtimeHeight,
    runtimeTimestamp,
    createdAt: Math.max(0, Math.floor(Number(options.createdAt ?? Date.now()))),
    signers: options.signers.map(normalizeSigner),
    ...(options.meta ? { meta: structuredClone(options.meta) } : {}),
    checkpoint,
    checkpointHash: computeRuntimeRecoveryCheckpointHash(checkpoint),
    frames: structuredClone(options.frames),
  });
};
