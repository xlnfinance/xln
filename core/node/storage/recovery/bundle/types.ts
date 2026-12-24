import type { PersistedFrameJournal } from '../../types';

export type RuntimeRecoverySignerV1 = {
  index: number;
  derivationIndex?: number;
  address: string;
  name: string;
  entityId?: string;
  jurisdiction?: string;
};

export type RuntimeRecoveryMetaV1 = {
  label?: string;
  activeSignerIndex?: number;
  loginType?: 'manual' | 'demo';
  requiresOnboarding?: boolean;
  createdAt?: number;
};

export type RuntimeRecoveryBundleV1 = {
  version: 1;
  kind?: 'snapshot' | 'journal_tail';
  runtimeId: string;
  runtimeHeight: number;
  runtimeTimestamp: number;
  createdAt: number;
  signers: RuntimeRecoverySignerV1[];
  checkpoint?: Record<string, unknown>;
  checkpointHash?: string;
  baseRuntimeHeight?: number;
  baseCheckpointHash?: string;
  /** Snapshot: one already-applied checkpoint-tip journal; tail: subsequent replay journals. */
  frames?: PersistedFrameJournal[];
  meta?: RuntimeRecoveryMetaV1;
  /** Index-1 runtime EOA signature over the canonical bundle with this field omitted. */
  signature: string;
};

/** Portable exact recording. Bundles remain the only state/replay codec. */
export type RuntimeRecording = {
  format: 'xln-runtime-recording';
  version: 1;
  runtimeId: string;
  baseHeight: number;
  targetHeight: number;
  createdAt: number;
  bundles: RuntimeRecoveryBundleV1[];
  bundleHashes: string[];
  manifestHash: string;
};

export type EncryptedRuntimeRecoveryBundleV1 = {
  version: 1;
  kind?: 'snapshot' | 'journal_tail';
  runtimeId: string;
  lookupKey: string;
  height: number;
  createdAt: number;
  bundleHash: string;
  baseRuntimeHeight?: number;
  baseCheckpointHash?: string;
  iv: string;
  ciphertext: string;
  compression?: 'gzip';
};

export type TowerModeV1 =
  | 'blind_backup'
  | 'delayed_last_resort';

export const normalizeTowerModeV1 = (mode: unknown): TowerModeV1 => {
  if (mode === undefined) return 'blind_backup';
  if (mode === 'blind_backup' || mode === 'delayed_last_resort') return mode;
  throw new Error(`TOWER_MODE_INVALID:${String(mode)}`);
};

type TowerActionKindV1 = 'counter_dispute_only';

export type TowerProofBody = {
  watchSeed: string;
  leftResponseSeconds: bigint;
  rightResponseSeconds: bigint;
  offdeltas: bigint[];
  tokenIds: bigint[];
  transformers: Array<{
    transformerAddress: string;
    encodedBatch: string;
    allowances: Array<{
      deltaIndex: bigint;
      rightAllowance: bigint;
      leftAllowance: bigint;
    }>;
  }>;
};

export type TowerFinalDisputeProof = {
  counterentity: string;
  finalNonce: number;
  proposerIsLeft: boolean;
  finalProofbody: TowerProofBody;
  leftArguments: string;
  rightArguments: string;
  sig: string;
};

export type TowerCounterDisputeRemedy = {
  version: 1;
  type: 'counter_dispute_remedy';
  rpcUrl: string;
  chainId: number;
  depositoryAddress: string;
  watchedEntityId: string;
  towerAddress: string;
  lastResortWindowSeconds: number;
  appointmentSequence: number;
  ownerAuthorizationHanko: string;
  /** Preimages the owner knew for payments of the signed body. The tower publishes the ones that pay the owner. */
  paymentSecrets: string[];
  latestProof: TowerFinalDisputeProof;
};

export type TowerEncryptedPayloadV1 = {
  version: 1;
  type: 'tower_encrypted_payload';
  alg: 'watch-seed-aes-256-gcm';
  iv: string;
  ciphertext: string;
};

export type TowerLastResortWatchV1 = {
  rpcUrl: string;
  chainId: number;
  depositoryAddress: string;
  watchedEntityId: string;
  counterentity: string;
};

export type TowerLastResortPayloadV1 = {
  triggerHint: string;
  watch: TowerLastResortWatchV1;
  encryptedRemedy: string;
  actionKind: TowerActionKindV1;
  appointmentSequence: number;
  proofNonce: number;
  proofBodyHash: string;
  responseMode: 'last_resort';
  lastResortWindowSeconds: number;
  maxFeeToken?: string;
  feeBudget?: string;
};

export type TowerAppointmentOwnerProofV1 = {
  runtimeId: string;
  signedAt: number;
  signature: string;
};

export type TowerAppointmentV1 = {
  type: 'tower_appointment';
  version: 1;
  towerMode?: TowerModeV1;
  lookupKey: string;
  slot?: number;
  bundle: EncryptedRuntimeRecoveryBundleV1;
  /** Required for a backup, refused elsewhere: the bundle hash of the copy that it replaces at this tower, or the zero hash. */
  replaces?: string;
  lastResortPayload?: TowerLastResortPayloadV1;
  ownerProof: TowerAppointmentOwnerProofV1;
};

export type TowerReceiptV1 = {
  type: 'tower_receipt';
  version: 1;
  towerId: string;
  lookupKey: string;
  runtimeId: string;
  height: number;
  bundleHash: string;
  towerMode?: TowerModeV1;
  slot?: number;
  storedAt?: number;
  receivedAt: number;
  /** Missing/null is signed as zero and promises no retention lifetime. */
  expiresAt?: number | null;
  sequence: number;
  retainedSlots: number;
  storedBytes?: number;
  maxStoredBytes?: number;
  quotaOk?: boolean;
  appointmentSequence?: number | null;
  towerSignature?: string;
};

export type TowerRestoreRequestV1 = {
  lookupKey: string;
};

export type TowerRestoreResponseV1 = {
  ok: true;
  receipt: TowerReceiptV1;
  bundles: EncryptedRuntimeRecoveryBundleV1[];
};

export type TowerDiscoverResponseV1 = {
  ok: true;
  lookupKey: string;
  available: boolean;
  latestReceipt: TowerReceiptV1 | null;
};
