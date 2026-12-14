import { strict as assert } from 'node:assert';
import { computeAddress, getBytes, zeroPadValue } from 'ethers';

import { prepareSignedBatch } from '../../../core/hanko/batch';
import type { JAdapter } from '../../../core/jurisdiction/adapter';
import { buildExternalTokenToReserveBatch } from '../../../core/jurisdiction/adapter/events/contract-codec';
import { deriveDrillParties } from './watchtower-appointment';
import { STAND_KEY, type VerifiedStand } from './watchtower-stand-guard';

export const TOKEN_ID = 1;
export const RESERVE = 1_000n;
const FOUNDATION = zeroPadValue('0x01', 32);

type FundingAdapter = Pick<JAdapter,
  'getTokenRegistry' | 'getErc20Balance' | 'getErc20Allowance' | 'approveErc20' |
  'getEntityNonce' | 'getReserves' | 'processBatch'
>;

// Foundation pays with its own TRC-20 balance and signs its own batch. The
// watched Entity only receives reserves. Its TVM account must remain inactive.
export const fundWatchedReserve = async (adapter: FundingAdapter, stand: VerifiedStand): Promise<void> => {
  const { entityId } = deriveDrillParties().watched;
  const { depository } = stand.contracts;
  const { tokenEvm } = stand;
  const token = (await adapter.getTokenRegistry()).find(entry => entry.tokenId === TOKEN_ID);
  assert(token && token.tokenType === 0 && token.externalTokenId === 0n &&
    token.address.toLowerCase() === tokenEvm.toLowerCase(), 'NATIVE_WATCHTOWER_TOKEN_MISMATCH');
  const signingKey = `0x${STAND_KEY}`;
  const key = getBytes(signingKey);
  const payer = computeAddress(signingKey);
  const balance = await adapter.getErc20Balance(tokenEvm, payer);
  assert(balance >= RESERVE, 'NATIVE_WATCHTOWER_FUNDING_BALANCE');
  assert.equal(await adapter.getReserves(entityId, TOKEN_ID), 0n, 'NATIVE_WATCHTOWER_RESERVE_NOT_EMPTY');
  if (await adapter.getErc20Allowance(tokenEvm, payer, depository) < RESERVE) {
    await adapter.approveErc20(key, tokenEvm, depository, RESERVE, { entityId: FOUNDATION, tokenId: TOKEN_ID });
  }
  const batch = buildExternalTokenToReserveBatch({
    entityId, tokenAddress: tokenEvm, amount: RESERVE, internalTokenId: TOKEN_ID,
  });
  const nonce = await adapter.getEntityNonce(FOUNDATION);
  const signed = prepareSignedBatch(batch, FOUNDATION, key, BigInt(stand.chainId), depository, nonce);
  const receipt = await adapter.processBatch(FOUNDATION, signed.encodedBatch, signed.hankoData, signed.nextNonce);
  assert(receipt.events.some(event =>
    event.name === 'ReserveUpdated' &&
    String(event.args['entity']).toLowerCase() === entityId &&
    Number(event.args['tokenId']) === TOKEN_ID &&
    String(event.args['newBalance']) === String(RESERVE)
  ), 'NATIVE_WATCHTOWER_FUNDING_RECEIPT');
  assert.equal(await adapter.getReserves(entityId, TOKEN_ID), RESERVE, 'NATIVE_WATCHTOWER_FUNDING_CREDIT');
  assert.equal(await adapter.getErc20Balance(tokenEvm, payer), balance - RESERVE, 'NATIVE_WATCHTOWER_FUNDING_DEBIT');
};
