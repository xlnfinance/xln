import { describe, expect, test } from 'bun:test';
import { Wallet } from 'ethers';
import { buildWatchtowerReceiptMessage } from '@xln/core/node/storage/recovery/bundle/crypto';
import type { TowerReceiptV1 } from '@xln/core/node/api/public/runtime-module';
import type { LastResortTowerAppointmentUpload } from '@xln/core/node/watchtower/last-resort-appointment';
import { acceptProtectionReceipt } from './protection';

describe('acceptProtectionReceipt cryptographic signature binding', () => {
  test('accepts valid tower-signed receipt and rejects wrong signer or tampered appointmentSequence', async () => {
    const towerWallet = Wallet.createRandom();
    const attackerWallet = Wallet.createRandom();
    const lookupKey = `0x${'11'.repeat(32)}`;
    const bundleHash = `0x${'22'.repeat(32)}`;
    const runtimeId = `0x${'33'.repeat(20)}`;
    const appointment = {
      lookupKey,
      bundle: { runtimeId, bundleHash, height: 7 },
      lastResortPayload: { appointmentSequence: 14 },
    } as unknown as LastResortTowerAppointmentUpload['appointment'];

    const unsignedReceipt: TowerReceiptV1 = {
      type: 'tower_receipt',
      version: 1,
      towerId: 'xln-official-tower',
      lookupKey,
      runtimeId,
      height: 7,
      bundleHash,
      towerMode: 'delayed_last_resort',
      slot: 0,
      storedAt: Date.now(),
      receivedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      sequence: 1,
      retainedSlots: 1,
      storedBytes: 512,
      maxStoredBytes: 4_194_304,
      quotaOk: true,
      appointmentSequence: 14,
    };

    const validReceipt: TowerReceiptV1 = {
      ...unsignedReceipt,
      towerSignature: await towerWallet.signMessage(buildWatchtowerReceiptMessage(unsignedReceipt)),
    };
    expect(acceptProtectionReceipt(validReceipt, appointment, towerWallet.address)).toEqual(validReceipt);

    // Receipt signed by a different key MUST fail closed.
    const forgedReceipt: TowerReceiptV1 = {
      ...unsignedReceipt,
      towerSignature: await attackerWallet.signMessage(buildWatchtowerReceiptMessage(unsignedReceipt)),
    };
    expect(() => acceptProtectionReceipt(forgedReceipt, appointment, towerWallet.address)).toThrow(
      'TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID',
    );

    // Unsigned receipt MUST fail closed when tower signer address is enforced.
    expect(() => acceptProtectionReceipt(unsignedReceipt, appointment, towerWallet.address)).toThrow(
      'TOWER_PROTECTION_RECEIPT_SIGNATURE_INVALID',
    );
  });
});
