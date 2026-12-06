import { assertWatchtowerSubmissionSupported } from './submission-support';
import { ethers } from 'ethers';
import { deserializeTaggedJson, serializeTaggedJson } from '../../protocol/serialization';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../protocol/boundary-validation';
import type {
  TowerAppointmentV1,
  TowerDiscoverResponseV1,
  TowerRestoreRequestV1,
  TowerRestoreResponseV1,
} from '../storage/recovery/bundle/types';
import { normalizeTowerModeV1 } from '../storage/recovery/bundle/types';
import {
  buildTowerAppointmentOwnerMessage,
} from '../storage/recovery/bundle/crypto';
import type { WatchtowerStore } from './store';
import { normalizeLookupKey, WatchtowerGlobalQuotaError } from './store/db';
import type { StoredBoardExpiryStartRecord } from './store/types';
import { assertEncryptedLastResortPayload } from './store/appointments';
import { assertWatchtowerDepositoryAllowed, type WatchtowerSweepResult } from './action';
import { PushRegistrationQuotaError, type PushStore } from './push/store';
import {
  PUSH_REGISTRATION_MAX_CLOCK_SKEW_MS,
  verifyPushRegistration,
  verifyPushUnregister,
} from './push/registration';

const DEFAULT_MAX_JSON_BODY_BYTES = 128 * 1024;
const SMALL_MAX_JSON_BODY_BYTES = 8 * 1024;
const APPOINTMENT_ENVELOPE_MAX_BYTES = 64 * 1024;
const TOWER_APPOINTMENT_MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export const resolveAppointmentBodyLimit = (store: Pick<WatchtowerStore, 'maxStoredBytesPerLookupKey'>): number =>
  Math.max(
    DEFAULT_MAX_JSON_BODY_BYTES,
    store.maxStoredBytesPerLookupKey + APPOINTMENT_ENVELOPE_MAX_BYTES,
  );

const parseContentLength = (request: Request): number | null => {
  const header = request.headers.get('content-length');
  if (!header) return null;
  const parsed = Number(header);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
};

const readCappedRequestBody = async (request: Request, maxBytes: number): Promise<string> => {
  const contentLength = parseContentLength(request);
  if (contentLength !== null && contentLength > maxBytes) {
    throw new Error(`TOWER_BODY_TOO_LARGE: bytes=${contentLength} max=${maxBytes}`);
  }
  if (!request.body) return '';

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      throw new Error(`TOWER_BODY_TOO_LARGE: bytes=${total} max=${maxBytes}`);
    }
    chunks.push(value);
  }

  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buffer);
};

/** HTTP bytes are untrusted until the endpoint-specific decoder accepts them. */
const parseJsonBody = async (
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BODY_BYTES,
  tagged = false,
): Promise<unknown> => {
  const raw = await readCappedRequestBody(request, maxBytes);
  if (!raw.trim()) {
    throw new Error('TOWER_BODY_EMPTY');
  }
  return tagged ? deserializeTaggedJson(raw) : (JSON.parse(raw) as unknown);
};

const decodeTowerRestoreRequest = (value: unknown): TowerRestoreRequestV1 => {
  const body = requireBoundaryRecord(value, 'TOWER_RESTORE_BODY_INVALID');
  requireExactBoundaryKeys(body, ['lookupKey'], [], 'TOWER_RESTORE_BODY_FIELDS_INVALID');
  return { lookupKey: normalizeLookupKey(body['lookupKey']) };
};

const decodeTowerRecord = (value: unknown, code: string): Record<string, unknown> =>
  requireBoundaryRecord(value, code);

/**
 * Decode the transport envelope before any signed appointment field is read.
 * Signature verification authenticates values; it must not also be asked to
 * compensate for malformed JSON structure or unexpected schema fields.
 */
const decodeTowerAppointmentEnvelope = (value: unknown): TowerAppointmentV1 => {
  const appointment = decodeTowerRecord(value, 'TOWER_APPOINTMENT_INVALID');
  requireExactBoundaryKeys(
    appointment,
    ['type', 'version', 'lookupKey', 'bundle', 'ownerProof'],
    ['towerMode', 'slot', 'lastResortPayload'],
    'TOWER_APPOINTMENT_FIELDS_INVALID',
  );
  if (appointment['type'] !== 'tower_appointment' || appointment['version'] !== 1) {
    throw new Error('TOWER_APPOINTMENT_INVALID');
  }
  const bundle = decodeTowerRecord(appointment['bundle'], 'TOWER_BUNDLE_INVALID');
  requireExactBoundaryKeys(
    bundle,
    ['version', 'runtimeId', 'lookupKey', 'height', 'createdAt', 'bundleHash', 'iv', 'ciphertext'],
    ['kind', 'baseRuntimeHeight', 'baseCheckpointHash', 'compression'],
    'TOWER_BUNDLE_FIELDS_INVALID',
  );
  const ownerProof = decodeTowerRecord(appointment['ownerProof'], 'TOWER_APPOINTMENT_OWNER_PROOF_INVALID');
  requireExactBoundaryKeys(
    ownerProof,
    ['runtimeId', 'signedAt', 'signature'],
    [],
    'TOWER_APPOINTMENT_OWNER_PROOF_FIELDS_INVALID',
  );
  const lastResortPayload = appointment['lastResortPayload'];
  if (lastResortPayload !== undefined) {
    const payload = decodeTowerRecord(lastResortPayload, 'TOWER_LAST_RESORT_PAYLOAD_INVALID');
    requireExactBoundaryKeys(
      payload,
      [
        'triggerHint', 'watch', 'encryptedRemedy', 'actionKind', 'appointmentSequence', 'proofNonce',
        'proofBodyHash', 'responseMode', 'lastResortWindowSeconds',
      ],
      ['maxFeeToken', 'feeBudget'],
      'TOWER_LAST_RESORT_PAYLOAD_FIELDS_INVALID',
    );
    const watch = decodeTowerRecord(payload['watch'], 'TOWER_LAST_RESORT_PAYLOAD_WATCH_MISSING');
    requireExactBoundaryKeys(
      watch,
      ['rpcUrl', 'chainId', 'depositoryAddress', 'watchedEntityId', 'counterentity'],
      [],
      'TOWER_LAST_RESORT_PAYLOAD_WATCH_FIELDS_INVALID',
    );
  }
  return appointment as TowerAppointmentV1;
};

const normalizeBytes32 = (value: unknown, label: string): string => {
  const normalized = String(value || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`TOWER_${label}_INVALID: ${String(value)}`);
  }
  return normalized;
};

const normalizeHexBytes = (value: unknown, label: string): string => {
  const normalized = String(value || '').trim().toLowerCase();
  if (!/^0x([0-9a-f]{2})*$/.test(normalized)) {
    throw new Error(`TOWER_${label}_INVALID`);
  }
  return normalized;
};

/**
 * The sweep and the stored reader accept only safe integers. A string, float
 * or 1e300 that ingress floored into a number was stored and then failed the
 * sweep on every pass, so ingress applies the same rule.
 */
const requireTowerInteger = (value: unknown, label: string, minimum = 0): number =>
  requireBoundaryInteger(value, `TOWER_${label}_INVALID`, minimum);

const optionalTowerInteger = (value: unknown, label: string): number | undefined =>
  value === undefined ? undefined : requireTowerInteger(value, label);

const quotaExceededStatus = (error: unknown, message: string): number =>
  error instanceof WatchtowerGlobalQuotaError ||
  error instanceof PushRegistrationQuotaError ||
  message.startsWith('TOWER_QUOTA_EXCEEDED') ||
  message.startsWith('TOWER_BODY_TOO_LARGE') ? 413 : 400;

const verifyEncryptedBundleShape = (appointment: TowerAppointmentV1): void => {
  if (!appointment.bundle || appointment.bundle.version !== 1) {
    throw new Error('TOWER_BUNDLE_VERSION_UNSUPPORTED');
  }
  const runtimeId = String(appointment.bundle.runtimeId || '').trim().toLowerCase();
  if (!runtimeId) {
    throw new Error('TOWER_BUNDLE_RUNTIME_ID_REQUIRED');
  }
  normalizeLookupKey(appointment.bundle.lookupKey);
  requireTowerInteger(appointment.bundle.height, 'BUNDLE_HEIGHT');
  requireTowerInteger(appointment.bundle.createdAt, 'BUNDLE_CREATED_AT');
  optionalTowerInteger(appointment.bundle.baseRuntimeHeight, 'BUNDLE_BASE_RUNTIME_HEIGHT');
  normalizeBytes32(appointment.bundle.bundleHash, 'BUNDLE_HASH');
  normalizeHexBytes(appointment.bundle.iv, 'BUNDLE_IV');
  const ciphertext = normalizeHexBytes(appointment.bundle.ciphertext, 'BUNDLE_CIPHERTEXT');
  if (ciphertext.length <= 2) {
    throw new Error('TOWER_BUNDLE_CIPHERTEXT_EMPTY');
  }
  if (appointment.bundle.compression !== undefined && appointment.bundle.compression !== 'gzip') {
    throw new Error(`TOWER_BUNDLE_COMPRESSION_UNSUPPORTED: ${String(appointment.bundle.compression)}`);
  }
};

/** Present only when this tower sweeps: it refuses appointments it could never act on. */
type TowerActionRpcPolicy = (rpcUrl: string) => void;

const verifyLastResortWatch = (watch: unknown, assertActionRpcUrl: TowerActionRpcPolicy | undefined): void => {
  if (!watch || typeof watch !== 'object') {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_WATCH_MISSING');
  }
  const candidate = watch as Record<string, unknown>;
  const rpcUrl = String(candidate['rpcUrl'] || '').trim();
  if (!rpcUrl || rpcUrl.length > 512 || !/^https?:\/\//i.test(rpcUrl)) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_WATCH_RPC_INVALID');
  }
  assertActionRpcUrl?.(rpcUrl);
  requireTowerInteger(candidate['chainId'], 'LAST_RESORT_PAYLOAD_WATCH_CHAIN_ID', 1);
  assertWatchtowerSubmissionSupported(Number(candidate['chainId']));
  if (!ethers.isAddress(String(candidate['depositoryAddress'] || ''))) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_WATCH_DEPOSITORY_INVALID');
  }
  assertWatchtowerDepositoryAllowed(Number(candidate['chainId']), String(candidate['depositoryAddress']));
  normalizeBytes32(candidate['watchedEntityId'], 'LAST_RESORT_PAYLOAD_WATCH_ENTITY');
  normalizeBytes32(candidate['counterentity'], 'LAST_RESORT_PAYLOAD_WATCH_COUNTERENTITY');
};

const verifyLastResortPayload = (
  lastResortPayload: TowerAppointmentV1['lastResortPayload'],
  assertActionRpcUrl: TowerActionRpcPolicy | undefined,
): void => {
  if (!lastResortPayload) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_MISSING');
  }
  if (lastResortPayload.actionKind !== 'counter_dispute_only') {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_ACTION_KIND_UNSUPPORTED');
  }
  if (lastResortPayload.responseMode !== 'last_resort') {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_RESPONSE_MODE_UNSUPPORTED');
  }
  verifyLastResortWatch(lastResortPayload.watch, assertActionRpcUrl);
  const triggerHint = String(lastResortPayload.triggerHint || '').trim();
  if (!triggerHint || triggerHint.length > 256) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_TRIGGER_HINT_INVALID');
  }
  requireTowerInteger(lastResortPayload.appointmentSequence, 'LAST_RESORT_PAYLOAD_APPOINTMENT_SEQUENCE', 1);
  requireTowerInteger(lastResortPayload.proofNonce, 'LAST_RESORT_PAYLOAD_PROOF_NONCE', 1);
  normalizeBytes32(lastResortPayload.proofBodyHash, 'LAST_RESORT_PAYLOAD_PROOF_BODY_HASH');
  requireTowerInteger(lastResortPayload.lastResortWindowSeconds, 'LAST_RESORT_PAYLOAD_LAST_RESORT_WINDOW', 1);
  assertEncryptedLastResortPayload(lastResortPayload);
};

const verifyTowerAppointment = (
  input: unknown,
  assertActionRpcUrl: TowerActionRpcPolicy | undefined,
): TowerAppointmentV1 => {
  const appointment = decodeTowerAppointmentEnvelope(input);
  if (!appointment || appointment.type !== 'tower_appointment' || appointment.version !== 1) {
    throw new Error('TOWER_APPOINTMENT_INVALID');
  }
  verifyEncryptedBundleShape(appointment);
  const lookupKey = normalizeLookupKey(appointment.lookupKey);
  if (appointment.bundle.lookupKey !== lookupKey) {
    throw new Error('TOWER_APPOINTMENT_LOOKUP_MISMATCH');
  }
  const runtimeId = String(appointment.ownerProof?.runtimeId || '').trim().toLowerCase();
  if (!runtimeId || runtimeId !== String(appointment.bundle.runtimeId || '').trim().toLowerCase()) {
    throw new Error('TOWER_APPOINTMENT_RUNTIME_ID_MISMATCH');
  }
  const signedAt = requireTowerInteger(appointment.ownerProof.signedAt, 'APPOINTMENT_SIGNED_AT', 1);
  if (Math.abs(Date.now() - signedAt) > TOWER_APPOINTMENT_MAX_CLOCK_SKEW_MS) {
    throw new Error('TOWER_APPOINTMENT_STALE');
  }
  const slot = optionalTowerInteger(appointment.slot, 'APPOINTMENT_SLOT') ?? 0;
  const towerMode = normalizeTowerModeV1(appointment.towerMode);
  if (towerMode === 'blind_backup' && appointment.lastResortPayload) {
    throw new Error('TOWER_BACKUP_LAST_RESORT_PAYLOAD_FORBIDDEN');
  }
  if (towerMode === 'delayed_last_resort') {
    verifyLastResortPayload(appointment.lastResortPayload, assertActionRpcUrl);
  }
  const message = buildTowerAppointmentOwnerMessage(
    runtimeId,
    towerMode,
    lookupKey,
    slot,
    appointment.bundle,
    signedAt,
    appointment.lastResortPayload,
  );
  const recovered = ethers.verifyMessage(message, String(appointment.ownerProof?.signature || '')).toLowerCase();
  if (recovered !== runtimeId) {
    throw new Error(`TOWER_APPOINTMENT_SIGNATURE_INVALID: recovered=${recovered} expected=${runtimeId}`);
  }
  return {
    ...appointment,
    towerMode,
    lookupKey,
    slot,
    ownerProof: {
      ...appointment.ownerProof,
      runtimeId,
      signedAt,
      signature: String(appointment.ownerProof.signature || ''),
    },
    bundle: {
      ...appointment.bundle,
      runtimeId,
      lookupKey,
    },
  };
};

const errorResponse = (error: unknown): Response => {
  const message = error instanceof Error ? error.message : String(error);
  return new Response(
    serializeTaggedJson({ ok: false, error: message }),
    {
      status: quotaExceededStatus(error, message),
      headers: { 'content-type': 'application/json' },
    },
  );
};

export const handleTowerAppointment = async (
  req: Request,
  store: WatchtowerStore,
  assertActionRpcUrl?: TowerActionRpcPolicy,
): Promise<Response> => {
  try {
    // The HTTP envelope must be able to carry any bundle that the configured
    // storage quota can accept. Keep a bounded allowance for signatures and
    // appointment metadata; the store still enforces the authoritative quota.
    const body = await parseJsonBody(req, resolveAppointmentBodyLimit(store));
    if (Array.isArray(body) && body.length !== 2) throw new Error('TOWER_ARCHIVE_PAIR_INVALID');
    const receipt = Array.isArray(body)
      ? await store.upsertRecoveryArchive([
          verifyTowerAppointment(body[0], assertActionRpcUrl),
          verifyTowerAppointment(body[1], assertActionRpcUrl),
        ])
      : await store.upsertAppointment(verifyTowerAppointment(body, assertActionRpcUrl));
    return new Response(serializeTaggedJson({ ok: true, receipt }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const buildBoardExpiryOwnerMessage = (payload: {
  runtimeId: string;
  lookupKey: string;
  chainId: number;
  depositoryAddress: string;
  watchedEntityId: string;
  counterentity: string;
  retiredBoardHash: string;
  expiryWindowSeconds: number;
  appointmentSequence: number;
  ownerSignedAt: number;
  ownerAuthorizationHanko: string;
  initialProof: Record<string, unknown>;
}): string => {
  const hankoHash = ethers.keccak256(String(payload.ownerAuthorizationHanko));
  const proofHash = ethers.keccak256(ethers.toUtf8Bytes(serializeTaggedJson(payload.initialProof)));
  return [
    'xln:tower:board-expiry:v1',
    payload.runtimeId.toLowerCase(),
    payload.lookupKey.toLowerCase(),
    String(payload.chainId),
    payload.depositoryAddress.toLowerCase(),
    payload.watchedEntityId.toLowerCase(),
    payload.counterentity.toLowerCase(),
    payload.retiredBoardHash.toLowerCase(),
    String(payload.expiryWindowSeconds),
    String(payload.appointmentSequence),
    String(payload.ownerSignedAt),
    hankoHash.toLowerCase(),
    proofHash.toLowerCase(),
  ].join('|');
};

const MAX_BOARD_EXPIRY_WINDOW_SECONDS = 7 * 86_400;

const verifyTowerBoardExpiry = (
  input: unknown,
  assertActionRpcUrl: TowerActionRpcPolicy | undefined,
): StoredBoardExpiryStartRecord => {
  const body = decodeTowerRecord(input, 'TOWER_BOARD_EXPIRY_INVALID');
  requireExactBoundaryKeys(
    body,
    [
      'type', 'version', 'lookupKey', 'ownerProof', 'rpcUrl', 'chainId',
      'depositoryAddress', 'watchedEntityId', 'counterentity', 'retiredBoardHash',
      'expiryWindowSeconds', 'appointmentSequence', 'ownerAuthorizationHanko', 'initialProof',
    ],
    [],
    'TOWER_BOARD_EXPIRY_FIELDS_INVALID',
  );
  if (body['type'] !== 'tower_board_expiry' || body['version'] !== 1) {
    throw new Error('TOWER_BOARD_EXPIRY_INVALID');
  }
  const lookupKey = normalizeLookupKey(body['lookupKey']);
  const ownerProof = decodeTowerRecord(body['ownerProof'], 'TOWER_BOARD_EXPIRY_OWNER_PROOF_INVALID');
  requireExactBoundaryKeys(ownerProof, ['runtimeId', 'signedAt', 'signature'], [], 'TOWER_BOARD_EXPIRY_OWNER_PROOF_FIELDS_INVALID');
  const runtimeId = String(ownerProof['runtimeId'] || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(runtimeId)) throw new Error('TOWER_BOARD_EXPIRY_RUNTIME_ID_INVALID');
  const ownerSignedAt = requireTowerInteger(ownerProof['signedAt'], 'BOARD_EXPIRY_SIGNED_AT', 1);
  if (Math.abs(Date.now() - ownerSignedAt) > TOWER_APPOINTMENT_MAX_CLOCK_SKEW_MS) {
    throw new Error('TOWER_BOARD_EXPIRY_STALE');
  }
  const rpcUrl = String(body['rpcUrl'] || '').trim();
  if (!rpcUrl || rpcUrl.length > 512 || !/^https?:\/\//i.test(rpcUrl)) {
    throw new Error('TOWER_BOARD_EXPIRY_RPC_INVALID');
  }
  assertActionRpcUrl?.(rpcUrl);
  const chainId = requireTowerInteger(body['chainId'], 'BOARD_EXPIRY_CHAIN_ID', 1);
  assertWatchtowerSubmissionSupported(chainId);
  const rawDepository = String(body['depositoryAddress'] || '').trim();
  if (!ethers.isAddress(rawDepository)) throw new Error('TOWER_BOARD_EXPIRY_DEPOSITORY_INVALID');
  const depositoryAddress = assertWatchtowerDepositoryAllowed(chainId, rawDepository);
  const watchedEntityId = normalizeBytes32(body['watchedEntityId'], 'BOARD_EXPIRY_ENTITY');
  const counterentity = normalizeBytes32(body['counterentity'], 'BOARD_EXPIRY_COUNTERENTITY');
  const retiredBoardHash = normalizeBytes32(body['retiredBoardHash'], 'BOARD_EXPIRY_BOARD');
  const expiryWindowSeconds = requireTowerInteger(body['expiryWindowSeconds'], 'BOARD_EXPIRY_WINDOW', 1);
  if (expiryWindowSeconds > MAX_BOARD_EXPIRY_WINDOW_SECONDS) {
    throw new Error(`TOWER_BOARD_EXPIRY_WINDOW_TOO_LARGE:${expiryWindowSeconds}`);
  }
  const appointmentSequence = requireTowerInteger(body['appointmentSequence'], 'BOARD_EXPIRY_SEQUENCE', 1);
  const ownerAuthorizationHanko = normalizeHexBytes(body['ownerAuthorizationHanko'], 'BOARD_EXPIRY_HANKO');
  if (ownerAuthorizationHanko.length <= 2) throw new Error('TOWER_BOARD_EXPIRY_HANKO_EMPTY');
  const proof = decodeTowerRecord(body['initialProof'], 'TOWER_BOARD_EXPIRY_PROOF_INVALID');
  requireExactBoundaryKeys(
    proof,
    [
      'counterentity', 'nonce', 'proposerIsLeft', 'proofbodyHash', 'initialProofbody',
      'watchSeed', 'sig', 'starterInitialArguments', 'starterCounterArguments', 'starterCounterProofCommitment',
    ],
    [],
    'TOWER_BOARD_EXPIRY_PROOF_FIELDS_INVALID',
  );
  const proofCounterentity = normalizeBytes32(proof['counterentity'], 'BOARD_EXPIRY_PROOF_COUNTERENTITY');
  if (proofCounterentity !== counterentity) throw new Error('TOWER_BOARD_EXPIRY_PROOF_COUNTER_MISMATCH');
  const nonce = requireTowerInteger(proof['nonce'], 'BOARD_EXPIRY_PROOF_NONCE', 0);
  if (typeof proof['proposerIsLeft'] !== 'boolean') throw new Error('TOWER_BOARD_EXPIRY_PROOF_LEFT_INVALID');
  const proofbodyHash = normalizeBytes32(proof['proofbodyHash'], 'BOARD_EXPIRY_PROOF_BODY_HASH');
  const initialProofbody = decodeTowerRecord(proof['initialProofbody'], 'TOWER_BOARD_EXPIRY_PROOF_BODY_INVALID');
  const watchSeed = normalizeBytes32(proof['watchSeed'], 'BOARD_EXPIRY_PROOF_WATCH_SEED');
  const sig = normalizeHexBytes(proof['sig'], 'BOARD_EXPIRY_PROOF_SIG');
  if (sig.length <= 2) throw new Error('TOWER_BOARD_EXPIRY_PROOF_SIG_EMPTY');
  const starterInitialArguments = normalizeHexBytes(proof['starterInitialArguments'], 'BOARD_EXPIRY_PROOF_ARGS');
  const starterCounterArguments = normalizeHexBytes(proof['starterCounterArguments'], 'BOARD_EXPIRY_PROOF_CARGS');
  const starterCounterProofCommitment = normalizeBytes32(
    proof['starterCounterProofCommitment'],
    'BOARD_EXPIRY_PROOF_COMMITMENT',
  );
  const initialProof = {
    counterentity: proofCounterentity,
    nonce,
    proposerIsLeft: proof['proposerIsLeft'],
    proofbodyHash,
    initialProofbody,
    watchSeed,
    sig,
    starterInitialArguments,
    starterCounterArguments,
    starterCounterProofCommitment,
  };
  const message = buildBoardExpiryOwnerMessage({
    runtimeId,
    lookupKey,
    chainId,
    depositoryAddress,
    watchedEntityId,
    counterentity,
    retiredBoardHash,
    expiryWindowSeconds,
    appointmentSequence,
    ownerSignedAt,
    ownerAuthorizationHanko,
    initialProof,
  });
  const recovered = ethers.verifyMessage(message, String(ownerProof['signature'] || '')).toLowerCase();
  if (recovered !== runtimeId) {
    throw new Error(`TOWER_BOARD_EXPIRY_SIGNATURE_INVALID: recovered=${recovered} expected=${runtimeId}`);
  }
  return {
    lookupKey,
    runtimeId,
    ownerSignedAt,
    rpcUrl,
    chainId,
    depositoryAddress,
    watchedEntityId,
    counterentity,
    retiredBoardHash,
    expiryWindowSeconds,
    appointmentSequence,
    ownerAuthorizationHanko,
    initialProof,
    updatedAt: ownerSignedAt,
  };
};

export const handleTowerBoardExpiry = async (
  req: Request,
  store: WatchtowerStore,
  assertActionRpcUrl?: TowerActionRpcPolicy,
): Promise<Response> => {
  try {
    const body = await parseJsonBody(req, DEFAULT_MAX_JSON_BODY_BYTES, true);
    const verified = verifyTowerBoardExpiry(body, assertActionRpcUrl);
    const stored = await store.upsertBoardExpiryStart(verified);
    return new Response(serializeTaggedJson({
      ok: true,
      lookupKey: stored.lookupKey,
      appointmentSequence: stored.appointmentSequence,
      updatedAt: stored.updatedAt,
    }), { headers: { 'content-type': 'application/json' } });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handleTowerRestore = async (req: Request, store: WatchtowerStore): Promise<Response> => {
  try {
    const body = decodeTowerRestoreRequest(await parseJsonBody(req));
    const lookupKey = body.lookupKey;
    const restored = await store.getLatest(lookupKey);
    if (!restored) {
      return new Response(serializeTaggedJson({ ok: false, error: 'TOWER_BUNDLE_NOT_FOUND' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const response: TowerRestoreResponseV1 = {
      ok: true,
      receipt: restored.receipt,
      bundles: restored.bundles,
    };
    return new Response(serializeTaggedJson(response), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handleTowerReceipt = async (lookupKey: string, store: WatchtowerStore): Promise<Response> => {
  try {
    const normalized = normalizeLookupKey(lookupKey);
    const receipt = await store.getLatestReceipt(normalized);
    if (!receipt) {
      return new Response(serializeTaggedJson({ ok: false, error: 'TOWER_RECEIPT_NOT_FOUND' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(serializeTaggedJson({ ok: true, receipt }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handleRecoveryDiscover = async (req: Request, store: WatchtowerStore): Promise<Response> => {
  try {
    const body = decodeTowerRestoreRequest(await parseJsonBody(req));
    const lookupKey = body.lookupKey;
    const latestReceipt = await store.getLatestReceipt(lookupKey);
    const response: TowerDiscoverResponseV1 = {
      ok: true,
      lookupKey,
      available: !!latestReceipt,
      latestReceipt,
    };
    return new Response(serializeTaggedJson(response), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handleRecoveryState = async (req: Request, store: WatchtowerStore): Promise<Response> =>
  handleTowerRestore(req, store);

export const handleRecoveryComplaint = async (req: Request, store: WatchtowerStore): Promise<Response> => {
  try {
    if (process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'] !== '1') {
      return new Response(serializeTaggedJson({ ok: false, error: 'TOWER_COMPLAINTS_DISABLED' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const body = decodeTowerRecord(await parseJsonBody(req, SMALL_MAX_JSON_BODY_BYTES), 'TOWER_COMPLAINT_BODY_INVALID');
    await store.appendComplaint({
      type: 'recovery_complaint',
      lookupKey: typeof body['lookupKey'] === 'string' ? body['lookupKey'] : undefined,
      reason: typeof body['reason'] === 'string' ? body['reason'] : 'unspecified',
      details: body['details'] && typeof body['details'] === 'object' ? body['details'] as Record<string, unknown> : undefined,
    });
    return new Response(serializeTaggedJson({ ok: true }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

/** The caller owns the sweep: its key, RPC allowlist and single-flight lock. */
export const handleWatchtowerSweep = async (
  req: Request,
  runSweep: (lookupKey: string | undefined) => Promise<WatchtowerSweepResult>,
): Promise<Response> => {
  try {
    const body = decodeTowerRecord(await parseJsonBody(req), 'TOWER_SWEEP_BODY_INVALID');
    const lookupKey = typeof body['lookupKey'] === 'string' ? normalizeLookupKey(body['lookupKey']) : undefined;
    const result = await runSweep(lookupKey);
    return new Response(serializeTaggedJson({ ok: true, ...result }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handleWatchtowerActions = async (lookupKey: string, store: WatchtowerStore): Promise<Response> => {
  try {
    const normalized = normalizeLookupKey(lookupKey);
    const receipts = await store.listActionReceipts(normalized);
    return new Response(serializeTaggedJson({ ok: true, receipts }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handlePushRegister = async (
  req: Request,
  store: PushStore,
  assertWatchRpcUrl?: (rpcUrl: string) => void,
): Promise<Response> => {
  try {
    const body = await parseJsonBody(req, SMALL_MAX_JSON_BODY_BYTES);
    const registration = verifyPushRegistration(body, {
      now: Date.now(),
      maxClockSkewMs: PUSH_REGISTRATION_MAX_CLOCK_SKEW_MS,
    });
    // The sweep watches only through operator-allowlisted RPCs.
    assertWatchRpcUrl?.(registration.rpcUrl);
    const stored = await store.registerToken(registration);
    return new Response(serializeTaggedJson({ ok: true, updatedAt: stored.updatedAt }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};

export const handlePushUnregister = async (req: Request, store: PushStore): Promise<Response> => {
  try {
    const body = await parseJsonBody(req, SMALL_MAX_JSON_BODY_BYTES);
    const { runtimeId, tokenHash, signedAt } = verifyPushUnregister(body, {
      now: Date.now(),
      maxClockSkewMs: PUSH_REGISTRATION_MAX_CLOCK_SKEW_MS,
    });
    const removed = await store.removeToken(runtimeId, tokenHash, signedAt);
    return new Response(serializeTaggedJson({ ok: true, removed }), {
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return errorResponse(error);
  }
};
