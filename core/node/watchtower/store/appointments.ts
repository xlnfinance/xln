import { ZeroHash } from 'ethers';
import { CodedError } from '../../../protocol/errors/coded-error';
import { assertWatchtowerSubmissionSupported } from '../submission-support';
import {
  normalizeTowerModeV1,
  type EncryptedRuntimeRecoveryBundleV1,
  type TowerAppointmentV1,
  type TowerLastResortPayloadV1,
  type TowerModeV1,
  type TowerReceiptV1,
} from '../../storage/recovery/bundle/types';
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
    const snapshots = bundles.filter(entry => entry.towerMode === 'blind_backup' && entry.bundle.kind !== 'journal_tail');
    const tails = bundles.filter(entry => entry.towerMode === 'blind_backup' && entry.bundle.kind === 'journal_tail');
    const latestSnapshot = snapshots[0];
    if (latestSnapshot) {
      pin(latestSnapshot);
      const matchingTail = tails.find(
        entry =>
          entry.slot === latestSnapshot.slot &&
          entry.bundle.runtimeId.toLowerCase() === latestSnapshot.bundle.runtimeId.toLowerCase() &&
          entry.bundle.baseRuntimeHeight === latestSnapshot.bundle.height &&
          entry.bundle.height >= latestSnapshot.bundle.height,
      );
      if (matchingTail && limit >= 2) pin(matchingTail);
    }
  }
  return [...pinned, ...bundles.filter(entry => !pinned.includes(entry))].slice(0, limit);
};

const pinRetainedBundleReceipts = (
  receipts: readonly TowerReceiptV1[],
  bundles: StoredLookupDoc['bundles'],
  maxBundles: number,
): TowerReceiptV1[] => {
  const pinned: TowerReceiptV1[] = [];
  const pinReceipt = (entry: TowerReceiptV1 | undefined): void => {
    if (entry && !pinned.includes(entry)) pinned.push(entry);
  };
  pinReceipt(receipts[0]);
  if (receipts.length > 0) {
    pinReceipt(receipts.reduce((best, item) => ((item.expiresAt ?? 0) > (best.expiresAt ?? 0) ? item : best)));
  }
  for (const bundle of bundles) {
    pinReceipt(receipts.find(item =>
      item.towerMode === bundle.towerMode && item.slot === bundle.slot && item.bundleHash === bundle.bundle.bundleHash));
  }
  return [...pinned, ...receipts.filter(item => !pinned.includes(item))].slice(0, Math.max(1, maxBundles));
};

type StoredBackup = StoredLookupDoc['bundles'][number];

/**
 * The copy that a restore returns: the one accepted last, with the snapshot that its journal tail extends. Its
 * height says nothing about its worth, because the log of an empty wallet grows by itself too.
 */
const newestBackup = (bundles: readonly StoredBackup[]): { snapshot: StoredBackup; tip: StoredBackup } | null => {
  const backups = bundles.filter(entry => entry.towerMode === 'blind_backup');
  const snapshot = backups.find(entry => entry.bundle.kind !== 'journal_tail');
  if (!snapshot) return null;
  const tail = backups.find(
    entry =>
      entry.bundle.kind === 'journal_tail' &&
      entry.slot === snapshot.slot &&
      entry.bundle.runtimeId.toLowerCase() === snapshot.bundle.runtimeId.toLowerCase() &&
      entry.bundle.baseRuntimeHeight === snapshot.bundle.height,
  );
  return { snapshot, tip: tail ?? snapshot };
};

/** An upload covers only the copy that it names, so the backup of another device is never lost to this one. */
const assertReplacesNewestBackup = (held: StoredLookupDoc, appointment: TowerAppointmentV1): void => {
  const newest = (newestBackup(held.bundles)?.tip.bundle.bundleHash ?? ZeroHash).toLowerCase();
  if (appointment.replaces?.toLowerCase() !== newest) {
    throw new CodedError('TOWER_BACKUP_NOT_NEWEST', `TOWER_BACKUP_NOT_NEWEST:${newest}`);
  }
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
  /** What the tower keeps before this upload. Both parts of an archive replace that one copy. */
  held: StoredLookupDoc = existing,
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
  if (
    existing.bundles.some(entry => entry.towerMode !== towerMode) ||
    existing.receipts.some(receipt => receipt.towerMode !== towerMode)
  ) {
    throw new Error(`TOWER_LOOKUP_MODE_MISMATCH:${towerMode}`);
  }
  if (towerMode === 'blind_backup') assertReplacesNewestBackup(held, appointment);
  const sequence = Math.max(0, ...existing.receipts.map(receipt => receipt.sequence || 0)) + 1;
  const ownerSignedAt = Math.max(0, Math.floor(Number(appointment.ownerProof.signedAt || 0)));
  const lastResortPayloadDigest = computeTowerLastResortPayloadDigest(appointment.lastResortPayload);
  const encryptedEnvelopeHash = computeEncryptedRuntimeRecoveryEnvelopeHash(appointment.bundle);
  if (towerMode === 'delayed_last_resort') {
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
    if (latestSameSlot?.lastResortPayload && appointment.lastResortPayload) {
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
      const existingProofNonce = Math.max(0, Math.floor(Number(latestSameSlot.lastResortPayload?.proofNonce || 0)));
      const incomingProofNonce = Math.max(0, Math.floor(Number(appointment.lastResortPayload?.proofNonce || 0)));
      const existingSeq = Math.max(0, Math.floor(Number(latestSameSlot.lastResortPayload?.appointmentSequence || 0)));
      const incomingSeq = Math.max(0, Math.floor(Number(appointment.lastResortPayload?.appointmentSequence || 0)));
      if (incomingProofNonce === existingProofNonce && incomingSeq === existingSeq) {
        throw new Error('TOWER_APPOINTMENT_REPLAY_MISMATCH');
      }
    }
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
  const nextEntries = [
    candidate,
    // A tail keeps the snapshot that it extends. A snapshot retires its whole slot, with the tail of the copy before.
    ...existing.bundles.filter(entry =>
      entry.slot !== slot
      || entry.towerMode !== towerMode
      || (appointment.bundle.kind === 'journal_tail' && entry.bundle.kind !== 'journal_tail')),
  ];
  const nextBundles = retainAppointmentBundles(
    // Backups stay in the order in which they were accepted.
    towerMode === 'blind_backup' ? nextEntries : sortStoredBundles(nextEntries),
    towerMode,
    context.maxBundlesPerLookupKey,
  );
  if (!nextBundles.includes(candidate)) throw new CodedError('TOWER_APPOINTMENT_NOT_RETAINED');
  const nextDoc: StoredLookupDoc = {
    lookupKey,
    runtimeId,
    updatedAt: context.now(),
    receipts: existing.receipts,
    bundles: nextBundles,
  };
  const appointmentSequence = Number.isFinite(Number(appointment.lastResortPayload?.appointmentSequence))
    ? Math.max(0, Math.floor(Number(appointment.lastResortPayload?.appointmentSequence || 0)))
    : null;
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
    storedBytes: 0,
    maxStoredBytes: context.maxStoredBytesPerLookupKey,
    quotaOk: true,
    appointmentSequence,
  };
  const placeholderReceipt: TowerReceiptV1 = { ...unsignedReceipt, towerSignature: '0x' + '00'.repeat(65) };
  nextDoc.receipts = pinRetainedBundleReceipts([placeholderReceipt, ...existing.receipts], nextBundles, context.maxBundlesPerLookupKey);
  const storedBytes = computeStoredLookupBytes(nextDoc);
  if (storedBytes > context.maxStoredBytesPerLookupKey) {
    throw new CodedError(
      'TOWER_QUOTA_EXCEEDED',
      `TOWER_QUOTA_EXCEEDED: bytes=${storedBytes} max=${context.maxStoredBytesPerLookupKey}`,
    );
  }
  const finalizedUnsignedReceipt: TowerReceiptV1 = { ...unsignedReceipt, storedBytes };
  const receipt = {
    ...finalizedUnsignedReceipt,
    towerSignature: await context.signer.signMessage(buildWatchtowerReceiptMessage(finalizedUnsignedReceipt)),
  };
  nextDoc.receipts = pinRetainedBundleReceipts([receipt, ...existing.receipts], nextBundles, context.maxBundlesPerLookupKey);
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
  const held = await readLookup(context, key) ?? emptyStoredDoc(key);
  let doc = held;
  for (const appointment of appointments) doc = await prepareAppointment(context, appointment, doc, held);
  for (const appointment of appointments) {
    if (!doc.bundles.some(entry => entry.encryptedEnvelopeHash === computeEncryptedRuntimeRecoveryEnvelopeHash(appointment.bundle)))
      throw new Error('TOWER_ARCHIVE_PAIR_NOT_RETAINED');
  }
  doc.receipts = pinRetainedBundleReceipts(doc.receipts, doc.bundles, context.maxBundlesPerLookupKey);
  // Signature, replaced-copy, retention and quota failures leave the prior complete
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
  const newest = newestBackup(existing.bundles);
  if (!newest) return null;
  const { snapshot, tip } = newest;
  // Only return a receipt cryptographically bound to the exact bundleHash of
  // either the selected tip or its base snapshot (never a stale slot receipt).
  const receiptOf = ({ slot, bundle }: StoredBackup): TowerReceiptV1 | undefined =>
    existing.receipts.find(receipt =>
      receipt.towerMode === 'blind_backup' && receipt.slot === slot && receipt.bundleHash === bundle.bundleHash);
  const receipt = receiptOf(tip) ?? receiptOf(snapshot);
  if (!receipt) return null;
  return {
    receipt,
    bundle: tip.bundle,
    bundles: tip === snapshot ? [snapshot.bundle] : [snapshot.bundle, tip.bundle],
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
