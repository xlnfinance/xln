/**
 * Mint Reserves Handler
 *
 * DIRECT MINT: Sends mint operation directly to J-machine (admin function)
 * Does NOT go through batch - minting is an admin operation, not a user transfer
 *
 * Flow:
 * 1. Entity requests mint
 * 2. J-machine directly mints via browserVM.debugFundReserves
 * 3. J-events route back with ReserveUpdated
 */

import { addMessage } from '../../../frame-events';
import { readConfiguredJurisdiction } from './configured-jurisdiction';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { refuse } from '../../processing/failures';
import type { EntityTxHandler } from '../../apply';

const jBatchActionLog = createStructuredLogger('entity.jbatch');

export const handleMintReserves: EntityTxHandler<'mintReserves'> = (newState, { data }, env) => {
  const { tokenId, amount } = data;
  if (amount < 0n) throw refuse('MINT_RESERVES_AMOUNT_NEGATIVE', amount);
  const { entityId, timestamp } = newState;
  const jurisdictionName = readConfiguredJurisdiction(env, newState, {
    missing: 'Jurisdiction unavailable for mint: entity jurisdiction is not configured',
    unavailable: 'Jurisdiction unavailable for mint',
  }, ({ name }) => name);
  if (jurisdictionName === undefined) return { newState, outputs: [], jOutputs: [] };

  addMessage(newState, `💰 Minting ${amount} of token ${tokenId}`);
  jBatchActionLog.debug('mint.queued', {
    entity: shortId(entityId),
    jurisdiction: jurisdictionName,
    tokenId,
    amount: amount.toString(),
  });
  // Direct mint bypasses the batch: it is an admin operation.
  return {
    newState,
    outputs: [],
    jOutputs: [{ jurisdictionName, jTxs: [{ type: 'mint', entityId, data: { entityId, tokenId, amount }, timestamp }] }],
  };
};
