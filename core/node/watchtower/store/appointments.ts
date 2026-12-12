import { CodedError } from '../../../protocol/errors/coded-error';
import { assertWatchtowerSubmissionSupported } from '../submission-support';
import type {
  EncryptedRuntimeRecoveryBundleV1,
  TowerAppointmentV1,
  TowerLastResortPayloadV1,
  TowerModeV1,
  TowerReceiptV1,
} from '../../storage/recovery/bundle/types';
import { normalizeTowerModeV1 } from '../../storage/recovery/bundle/types';
import {
  buildWatchtowerReceiptMessage,
  computeEncryptedRuntimeRecoveryEnvelopeHash,
  computeTowerLastResortPayloadDigest,
} from '../../storage/recovery/bundle/crypto';

export { buildWatchtowerReceiptMessage };
import { deserializeTaggedJson } from '../../../protocol/serialization';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';
import {
  computeStoredLookupBytes,
  emptyStoredDoc,
  ensureWatchtowerStoreOpen,
  normalizeLookupKey,
  readLookup,
  runSerializedAppointmentWrite,
  writeLookup,
} from './db';
import type { LastResortTowerAppointment, StoredLookupDoc, WatchtowerStoreContext } from './types';
import { decodeStoredLookupDoc, decodeWatchtowerStoredValue } from './decode';

const towerModeOf = (appointment: TowerAppointmentV1): TowerModeV1 => normalizeTowerModeV1(appointment.towerMode);

export class WatchtowerAppointmentNotRetainedError extends Error {
  readonly code = 'TOWER_APPOINTMENT_NOT_RETAINED';
  constructor() {
    super('TOWER_APPOINTMENT_NOT_RETAINED');
    this.name = 'WatchtowerAppointmentNotRetainedError';
  }
}

const slotOf = (appointment: TowerAppointmentV1): number => Math.max(0, Math.floor(Number(appointment.slot ?? 0)));

/** Ingress and the store both refuse a remedy the tower could read in plaintext. */
export const assertEncryptedLastResortPayload = (payload: TowerLastResortPayloadV1 | null | undefined): void => {
  const raw = String(payload?.encryptedRemedy || '').trim();
  if (!raw) throw new Error('TOWER_LAST_RESORT_PAYLOAD_REMEDY_MISSING');
  let parsed: Record<string, unknown>;
  try {
    parsed = requireBoundaryRecord(deserializeTaggedJson(raw), 'TOWER_LAST_RESORT_PAYLOAD_REMEDY_NOT_ENCRYPTED');
  } catch {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_REMEDY_NOT_ENCRYPTED');
  }
  if (
    parsed['type'] !== 'tower_encrypted_payload' ||
    parsed['version'] !== 1 ||
    parsed['alg'] !== 'watch-seed-aes-256-gcm' ||
    typeof parsed['iv'] !== 'string' ||
    typeof parsed['ciphertext'] !== 'string'
  ) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_REMEDY_NOT_ENCRYPTED');
  }
};

const sortStoredBundles = (bundles: StoredLookupDoc['bundles']): StoredLookupDoc['bundles'] =>
  bundles.sort((left, right) => {
    if (right.bundle.height !== left.bundle.height) return right.bundle.height - left.bundle.height;
    if (right.bundle.createdAt !== left.bundle.createdAt) return right.bundle.createdAt - left.bundle.createdAt;
    return right.slot - left.slot;
  });

const retainAppointmentBundles = (
  bundles: StoredLookupDoc['bundles'],
  towerMode: TowerModeV1,
  limit: number,
): StoredLookupDoc['bundles'] => {
  const pinned: StoredLookupDoc['bundles'] = [];
  const pin = (entry: StoredLookupDoc['bundles'][number] | undefined): void => {
    if (entry && !pinned.includes(entry)) pinned.push(entry);
  };
  if (towerMode === 'blind_backup') {
    pin(bundles.find(entry => entry.towerMode === 'blind_backup' && entry.bundle.kind !== 'journal_tail'));
    pin(bundles.find(entry => entry.towerMode === 'blind_backup' && entry.bundle.kind === 'journal_tail'));
  }
  return [...pinned, ...bundles.filter(entry => !pinned.includes(entry))].slice(0, limit);
};

const validateAppointmentMode = (appointment: TowerAppointmentV1, towerMode: TowerModeV1): void => {
  if (towerMode === 'blind_backup' && appointment.lastResortPayload) {
    throw new Error('TOWER_BACKUP_LAST_RESORT_PAYLOAD_FORBIDDEN');
  }
  if (towerMode === 'delayed_last_resort' && !appointment.lastResortPayload) {
    throw new Error('TOWER_LAST_RESORT_PAYLOAD_MISSING');
  }
  if (towerMode === 'delayed_last_resort') {
    const watch = appointment.lastResortPayload?.watch;
    if (!watch) throw new Error('TOWER_LAST_RESORT_PAYLOAD_WATCH_MISSING');
    assertWatchtowerSubmissionSupported(watch.chainId);
    assertEncryptedLastResortPayload(appointment.lastResortPayload);
  }
};

const prepareAppointment = async (
  context: WatchtowerStoreContext,
  appointment: TowerAppointmentV1,
  existing: StoredLookupDoc,
): Promise<StoredLookupDoc> => {
  const lookupKey = normalizeLookupKey(appointment.lookupKey);
  const towerMode = towerModeOf(appointment);
  const slot = slotOf(appointment);
  validateAppointmentMode(appointment, towerMode);
  const runtimeId = String(appointment.bundle.runtimeId || '')
    .trim()
    .toLowerCase();
  if (existing.runtimeId && existing.runtimeId !== runtimeId) {
    throw new Error(`TOWER_LOOKUP_RUNTIME_ID_MISMATCH:${existing.runtimeId}:${runtimeId}`);
  }
  const sequence = Math.max(0, ...existing.receipts.map(receipt => receipt.sequence || 0)) + 1;
  const ownerSignedAt = Math.max(0, Math.floor(Number(appointment.ownerProof.signedAt || 0)));
  const lastResortPayloadDigest = computeTowerLastResortPayloadDigest(appointment.lastResortPayload);
  const encryptedEnvelopeHash = computeEncryptedRuntimeRecoveryEnvelopeHash(appointment.bundle);
  const sameSlotEntries = existing.bundles.filter(
    entry =>
      entry.slot === slot
      && entry.towerMode === towerMode
      && (entry.bundle.kind ?? 'snapshot') === (appointment.bundle.kind ?? 'snapshot'),
  );
  const latestSameSlot = sameSlotEntries.reduce<(typeof sameSlotEntries)[number] | undefined>(
    (latest, entry) => {
      if (!latest) return entry;
      const entryHeight = Math.max(0, Math.floor(Number(entry.bundle.height || 0)));
      const latestHeight = Math.max(0, Math.floor(Number(latest.bundle.height || 0)));
      if (entryHeight !== latestHeight) return entryHeight > latestHeight ? entry : latest;
      return entry.ownerSignedAt > latest.ownerSignedAt ? entry : latest;
    },
    undefined,
  );
  const incomingHeight = Math.max(0, Math.floor(Number(appointment.bundle.height || 0)));
  const existingHeight = latestSameSlot
    ? Math.max(0, Math.floor(Number(latestSameSlot.bundle.height || 0)))
    : -1;
  if (
    latestSameSlot
    && (incomingHeight < existingHeight
      || (incomingHeight === existingHeight && latestSameSlot.ownerSignedAt > ownerSignedAt))
  ) {
    throw new Error('TOWER_APPOINTMENT_STALE');
  }
  if (
    towerMode === 'delayed_last_resort'
    && latestSameSlot?.lastResortPayload
    && appointment.lastResortPayload
  ) {
    const existingProofNonce = Math.max(0, Math.floor(Number(latestSameSlot.lastResortPayload.proofNonce || 0)));
    const incomingProofNonce = Math.max(0, Math.floor(Number(appointment.lastResortPayload.proofNonce || 0)));
    const existingSeq = Math.max(0, Math.floor(Number(latestSameSlot.lastResortPayload.appointmentSequence || 0)));
    const incomingSeq = Math.max(0, Math.floor(Number(appointment.lastResortPayload.appointmentSequence || 0)));
    if (incomingProofNonce < existingProofNonce || incomingSeq < existingSeq) {
      throw new Error('TOWER_APPOINTMENT_PROOF_STALE');
    }
  }
  if (
    latestSameSlot
    && incomingHeight === existingHeight
    && latestSameSlot.ownerSignedAt === ownerSignedAt
    && (
      latestSameSlot.encryptedEnvelopeHash !== encryptedEnvelopeHash
      || latestSameSlot.lastResortPayloadDigest !== lastResortPayloadDigest
    )
  ) {
    throw new Error('TOWER_APPOINTMENT_REPLAY_MISMATCH');
  }
  const candidate = {
    slot,
    towerMode,
    bundle: appointment.bundle,
    ownerSignedAt,
    encryptedEnvelopeHash,
    lastResortPayloadDigest,
    ...(appointment.lastResortPayload ? { lastResortPayload: structuredClone(appointment.lastResortPayload) } : {}),
  };
  const sortedBundles = sortStoredBundles([
    candidate,
    ...existing.bundles.filter(entry =>
      entry.slot !== slot
      || entry.towerMode !== towerMode
      || (entry.bundle.kind ?? 'snapshot') !== (appointment.bundle.kind ?? 'snapshot')),
  ]);
  const nextBundles = retainAppointmentBundles(sortedBundles, towerMode, context.maxBundlesPerLookupKey);
  if (!nextBundles.includes(candidate)) throw new WatchtowerAppointmentNotRetainedError();
  const nextDoc: StoredLookupDoc = {
    lookupKey,
    runtimeId,
    updatedAt: context.now(),
    receipts: existing.receipts,
    bundles: nextBundles,
  };
  const storedBytes = computeStoredLookupBytes(nextDoc);
  if (storedBytes > context.maxStoredBytesPerLookupKey) {
    throw new CodedError(
      'TOWER_QUOTA_EXCEEDED',
      `TOWER_QUOTA_EXCEEDED: bytes=${storedBytes} max=${context.maxStoredBytesPerLookupKey}`,
    );
  }
  const unsignedReceipt: TowerReceiptV1 = {
    type: 'tower_receipt',
    version: 1,
    towerId: context.towerId,
    lookupKey,
    runtimeId,
    height: Math.max(0, Math.floor(Number(appointment.bundle.height || 0))),
    bundleHash: appointment.bundle.bundleHash,
    towerMode,
    slot,
    storedAt: nextDoc.updatedAt,
    receivedAt: nextDoc.updatedAt,
    expiresAt: nextDoc.updatedAt + context.receiptTtlMs,
    sequence,
    retainedSlots: nextBundles.length,
    storedBytes,
    maxStoredBytes: context.maxStoredBytesPerLookupKey,
    quotaOk: true,
    appointmentSequence: Number.isFinite(Number(appointment.lastResortPayload?.appointmentSequence))
      ? Math.max(0, Math.floor(Number(appointment.lastResortPayload?.appointmentSequence || 0)))
      : null,
  };
  const receipt = {
    ...unsignedReceipt,
    towerSignature: await context.signer.signMessage(buildWatchtowerReceiptMessage(unsignedReceipt)),
  };
  // A newer short-TTL tail must not erase the snapshot's longer signed promise.
  // Missing/null expiry was signed as zero and grants no retention lifetime.
  const receipts = [receipt, ...existing.receipts];
  const strongest = receipts.reduce((best, candidate) =>
    (candidate.expiresAt ?? 0) > (best.expiresAt ?? 0) ? candidate : best);
  const pinned = strongest === receipt ? [receipt] : [receipt, strongest];
  nextDoc.receipts = [...pinned, ...receipts.filter(candidate => !pinned.includes(candidate))]
    .slice(0, context.maxBundlesPerLookupKey);
  return nextDoc;
};

export const upsertAppointment = async (
  context: WatchtowerStoreContext,
  appointment: TowerAppointmentV1,
): Promise<TowerReceiptV1> => runSerializedAppointmentWrite(
  context,
  async () => {
    const key = normalizeLookupKey(appointment.lookupKey);
    const doc = await prepareAppointment(context, appointment, await readLookup(context, key) ?? emptyStoredDoc(key));
    await writeLookup(context, doc);
    const receipt = doc.receipts[0];
    if (!receipt) throw new Error('TOWER_RECEIPT_MISSING');
    return receipt;
  },
);

/** One owner-signed checkpoint and matching tail, published as one lookup document. */
export const upsertRecoveryArchive = async (
  context: WatchtowerStoreContext,
  appointments: readonly [TowerAppointmentV1, TowerAppointmentV1],
): Promise<TowerReceiptV1> => runSerializedAppointmentWrite(context, async () => {
  const [snapshot, tail] = appointments;
  if (appointments.some(item => towerModeOf(item) !== 'blind_backup') ||
      snapshot.bundle.kind !== 'snapshot' || tail.bundle.kind !== 'journal_tail' ||
      snapshot.lookupKey !== tail.lookupKey || snapshot.bundle.runtimeId !== tail.bundle.runtimeId ||
      slotOf(snapshot) !== slotOf(tail) ||
      snapshot.ownerProof.signedAt !== tail.ownerProof.signedAt ||
      tail.bundle.baseRuntimeHeight !== snapshot.bundle.height || tail.bundle.height <= snapshot.bundle.height)
    throw new Error('TOWER_ARCHIVE_PAIR_INVALID');
  const key = normalizeLookupKey(snapshot.lookupKey);
  let doc = await readLookup(context, key) ?? emptyStoredDoc(key);
  for (const appointment of appointments) doc = await prepareAppointment(context, appointment, doc);
  for (const appointment of appointments) {
    if (!doc.bundles.some(entry => entry.encryptedEnvelopeHash === computeEncryptedRuntimeRecoveryEnvelopeHash(appointment.bundle)))
      throw new Error('TOWER_ARCHIVE_PAIR_NOT_RETAINED');
  }
  // Signature, stale/replay, retention and quota failures leave the prior complete
  // document intact. The blind tower binds visible identity/base metadata; the
  // recipient additionally authenticates and matches the encrypted checkpoint hash.
  await writeLookup(context, doc);
  const receipt = doc.receipts[0];
  if (!receipt) throw new Error('TOWER_RECEIPT_MISSING');
  return receipt;
});

export const getLatest = async (
  context: WatchtowerStoreContext,
  lookupKey: string,
): Promise<{
  receipt: TowerReceiptV1;
  bundle: EncryptedRuntimeRecoveryBundleV1;
  bundles: EncryptedRuntimeRecoveryBundleV1[];
} | null> => {
  const existing = await readLookup(context, lookupKey);
  if (!existing || existing.receipts.length === 0 || existing.bundles.length === 0) return null;
  const sorted = sortStoredBundles([...existing.bundles]);
  const snapshots = sorted.filter(entry => entry.towerMode === 'blind_backup' && entry.bundle.kind !== 'journal_tail');
  const journalTails = sorted.filter(
    entry => entry.towerMode === 'blind_backup' && entry.bundle.kind === 'journal_tail',
  );
  const candidates = snapshots
    .map(snapshot => {
      const tail = journalTails.find(
        entry =>
          entry.slot === snapshot.slot &&
          entry.bundle.baseRuntimeHeight === snapshot.bundle.height &&
          entry.bundle.height >= snapshot.bundle.height,
      );
      return { snapshot, tail, height: tail?.bundle.height ?? snapshot.bundle.height };
    })
    .sort((left, right) =>
      right.height !== left.height
        ? right.height - left.height
        : right.snapshot.bundle.height - left.snapshot.bundle.height,
    );
  const best = candidates[0];
  if (!best) return null;
  // Return every candidate slot at max height (deduplicated by bundleHash) so
  // client-side recovery detects conflicting signed tips at the same height
  // instead of silently trusting slot 0.
  const seenHashes = new Set<string>();
  const bundles: EncryptedRuntimeRecoveryBundleV1[] = [];
  const pushUnique = (bundle: EncryptedRuntimeRecoveryBundleV1): void => {
    if (seenHashes.has(bundle.bundleHash)) return;
    seenHashes.add(bundle.bundleHash);
    bundles.push(bundle);
  };
  for (const candidate of candidates) {
    if (candidate.height !== best.height) break;
    pushUnique(candidate.snapshot.bundle);
    if (candidate.tail) pushUnique(candidate.tail.bundle);
  }
  const selected = best.tail ?? best.snapshot;
  const selectedTip = best.tail ? best.tail.bundle : best.snapshot.bundle;
  // Only return a receipt cryptographically bound to the exact bundleHash of
  // either the selected tip or its base snapshot (never a stale slot receipt).
  const matchingReceipt =
    existing.receipts.find(
      receipt =>
        receipt.towerMode === 'blind_backup' &&
        receipt.slot === selected.slot &&
        receipt.bundleHash === selected.bundle.bundleHash,
    ) ??
    existing.receipts.find(
      receipt =>
        receipt.towerMode === 'blind_backup' &&
        receipt.slot === best.snapshot.slot &&
        receipt.bundleHash === best.snapshot.bundle.bundleHash,
    );
  if (!matchingReceipt) return null;
  return {
    receipt: matchingReceipt,
    bundle: selectedTip,
    bundles,
  };
};

export const getLatestReceipt = async (
  context: WatchtowerStoreContext,
  lookupKey: string,
): Promise<TowerReceiptV1 | null> => {
  const existing = await readLookup(context, lookupKey);
  return existing?.receipts[0] || null;
};

const compareLastResortBundles = (
  left: StoredLookupDoc['bundles'][number],
  right: StoredLookupDoc['bundles'][number],
): number => {
  const leftSequence = Math.max(0, Math.floor(Number(left.lastResortPayload?.appointmentSequence || 0)));
  const rightSequence = Math.max(0, Math.floor(Number(right.lastResortPayload?.appointmentSequence || 0)));
  if (rightSequence !== leftSequence) return rightSequence - leftSequence;
  const leftNonce = Math.max(0, Math.floor(Number(left.lastResortPayload?.proofNonce || 0)));
  const rightNonce = Math.max(0, Math.floor(Number(right.lastResortPayload?.proofNonce || 0)));
  if (rightNonce !== leftNonce) return rightNonce - leftNonce;
  if (right.bundle.height !== left.bundle.height) return right.bundle.height - left.bundle.height;
  if (right.bundle.createdAt !== left.bundle.createdAt) return right.bundle.createdAt - left.bundle.createdAt;
  return right.slot - left.slot;
};

/**
 * Minimum appointment sequence that fences out every appointment in `appointments`
 * (EntityRegistry.setWatchtowerMinSequence): one above the highest stored
 * appointmentSequence. Returns 1n when nothing is stored (the contract requires
 * newMinimum > current minimum > 0).
 */
export const watchtowerMinSequenceRevokingAll = (
  appointments: ReadonlyArray<Pick<LastResortTowerAppointment, 'lastResortPayload'>>,
): bigint => {
  let highest = 0n;
  for (const appointment of appointments) {
    const raw = Number(appointment.lastResortPayload?.appointmentSequence ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const sequence = BigInt(Math.floor(raw));
    if (sequence > highest) highest = sequence;
  }
  return highest + 1n;
};

export const listLatestLastResortAppointments = async (
  context: WatchtowerStoreContext,
): Promise<LastResortTowerAppointment[]> => {
  await ensureWatchtowerStoreOpen(context);
  const appointments: LastResortTowerAppointment[] = [];
  for await (const [key, raw] of context.db.iterator({ gte: 'lookup:', lte: 'lookup:\xff' })) {
    const doc = decodeWatchtowerStoredValue('lookup', String(key), String(raw), decodeStoredLookupDoc);
    const entry = doc.bundles
      .filter(candidate => candidate.towerMode === 'delayed_last_resort' && !!candidate.lastResortPayload)
      .sort(compareLastResortBundles)[0];
    if (!entry?.lastResortPayload) continue;
    appointments.push({
      lookupKey: doc.lookupKey,
      runtimeId: doc.runtimeId,
      towerMode: entry.towerMode,
      slot: entry.slot,
      bundle: entry.bundle,
      lastResortPayload: structuredClone(entry.lastResortPayload),
    });
  }
  return appointments;
};
