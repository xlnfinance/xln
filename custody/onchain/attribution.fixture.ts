import { id } from 'ethers';
import { deriveSignerAddressSync } from '../../core/account/crypto';
import { generateLazyEntityId } from '../../core/entity/factory';
import { signEntityHashes } from '../../core/hanko/signing';
import { computeBatchHankoHash, createEmptyBatch, encodeJBatch } from '../../core/jurisdiction/machine/batch';
import { createEmptyEnv } from '../../core/runtime';
import { decodeVerifiedReserveTransfer, reserveAttributionDigest, verifyReserveAttribution } from './attribution';
import { verifyHankoBatchReceipt } from './receipt';
import { hankoReceiptFixture } from './receipt.fixture';

const seed = 'custody-reserve-attribution-unit';
const issuer = generateLazyEntityId([deriveSignerAddressSync(seed, '1')], 1n).toLowerCase();
const custodyEntityId = id('custody');
const hubEntityId = id('hub');
const chainId = 31337;
const depository = '0x' + 'dd'.repeat(20);
const amount = 10n ** 19n + 1n;
export const reserveExample = { seed, issuer, custodyEntityId, hubEntityId, chainId, depository, amount };

export function single(kind: 'r2r' | 'r2c') {
  const batch = createEmptyBatch();
  const target = { receivingEntity: custodyEntityId, tokenId: 2 };
  if (kind === 'r2r') batch.reserveToReserve.push({ ...target, amount });
  else batch.reserveToCollateral.push({ ...target, pairs: [{ entity: hubEntityId, amount }] });
  return batch;
}

export async function fixture(encodedBatch: string, nonce = 7n, height = 123) {
  const env = createEmptyEnv(seed);
  const batchHash = computeBatchHankoHash(BigInt(chainId), depository, issuer, encodedBatch, nonce);
  const [observerState, evidence] = await hankoReceiptFixture({
    issuer,
    batchHash,
    nonce,
    chainId,
    depository,
    height,
    observerEntityId: custodyEntityId,
  });
  const receipt = await verifyHankoBatchReceipt(observerState, evidence);
  const context = { env, observerState, custodyEntityId, hubEntityId };
  const sign = async (description: string) => {
    const [hanko] = await signEntityHashes(env, issuer, '1', [reserveAttributionDigest(receipt, description)]);
    if (!hanko) throw new Error('SIGNATURE_MISSING');
    return { description, hanko };
  };
  return { receipt, evidence, context, sign };
}

export async function reserveDepositFixture(userId: string, kind: 'r2r' | 'r2c' = 'r2r', nonce = 7n) {
  const encoded = encodeJBatch(single(kind));
  const { receipt, context, sign } = await fixture(encoded, nonce);
  const transfer = decodeVerifiedReserveTransfer(receipt, encoded, context);
  const deposit = await verifyReserveAttribution(transfer, await sign('uid:' + userId), context);
  return { transfer, deposit, context, sign };
}
