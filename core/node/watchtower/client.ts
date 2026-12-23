import { verifyMessage } from 'ethers';
import { buildWatchtowerReceiptMessage } from '../storage/recovery/bundle/crypto';
import type { TowerAppointmentV1, TowerReceiptV1 } from '../storage/recovery/bundle/types';

/** Verify an exact backup or last-resort receipt against the tower signer supplied by the caller. */
export function verifyTowerReceipt(
  value: unknown,
  appointment: Pick<TowerAppointmentV1, 'lookupKey' | 'slot' | 'bundle' | 'lastResortPayload'>,
  expectedTowerSignerAddress: string | undefined,
): TowerReceiptV1 {
  if (!value || typeof value !== 'object') throw new Error('TOWER_RECEIPT_MISSING');
  const receipt = value as TowerReceiptV1;
  if (
    receipt.type !== 'tower_receipt' ||
    receipt.version !== 1 ||
    receipt.towerMode !== (appointment.lastResortPayload ? 'delayed_last_resort' : 'blind_backup') ||
    (receipt.slot ?? 0) !== (appointment.slot ?? 0) ||
    !Number.isSafeInteger(receipt.slot ?? 0) ||
    (receipt.slot ?? 0) < 0 ||
    !Number.isSafeInteger(receipt.sequence) ||
    receipt.sequence < 0 ||
    receipt.lookupKey !== appointment.lookupKey ||
    receipt.runtimeId !== appointment.bundle.runtimeId ||
    receipt.bundleHash !== appointment.bundle.bundleHash ||
    receipt.height !== appointment.bundle.height ||
    (receipt.appointmentSequence ?? null) !== (appointment.lastResortPayload?.appointmentSequence ?? null) ||
    receipt.quotaOk !== true ||
    !Number.isSafeInteger(receipt.expiresAt) ||
    Number(receipt.expiresAt) <= Date.now()
  ) {
    throw new Error('TOWER_PROTECTION_RECEIPT_MISMATCH_OR_EXPIRED');
  }
  if (!expectedTowerSignerAddress) throw new Error('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
  let recovered = '';
  try {
    recovered = typeof receipt.towerSignature === 'string'
      ? verifyMessage(buildWatchtowerReceiptMessage(receipt), receipt.towerSignature).toLowerCase()
      : '';
  } catch {
    recovered = '';
  }
  if (!recovered || recovered !== expectedTowerSignerAddress.toLowerCase()) {
    throw new Error('TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID');
  }
  return receipt;
}
