import { ZeroHash, zeroPadValue } from 'ethers';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import { compileOps } from '../../../protocol/settlement/operations';
import { batchOpCount, type JBatch } from '../../../jurisdiction/machine/batch';

export const hostedDepositAmount = 1_000_000n;

export const isHostedR2CBatch = (batch: JBatch, entityId: string, counterpartyId?: string, tokenId = 1) => {
  const [operation] = batch.reserveToCollateral;
  const pair = operation?.pairs[0];
  return (
    batchOpCount(batch) === 1 &&
    operation?.receivingEntity === entityId &&
    operation.tokenId === tokenId &&
    operation.pairs.length === 1 &&
    pair?.amount === hostedDepositAmount &&
    (counterpartyId === undefined || pair.entity === counterpartyId)
  );
};

export const isHostedWithdrawalBatch = (
  batch: JBatch,
  entityId: string,
  hubId: string,
  wallet: string,
  amount: bigint,
) => {
  const [settlement] = batch.settlements;
  const [exit] = batch.reserveToExternalToken;
  if (
    batchOpCount(batch) !== 2 ||
    !settlement ||
    !exit ||
    exit.receivingEntity !== zeroPadValue(wallet, 32).toLowerCase() ||
    exit.tokenId !== 1 ||
    exit.amount !== amount ||
    settlement.forgiveDebtsInTokenIds.length ||
    settlement.diffs.length !== 1
  )
    return false;
  const left = isLeftEntity(entityId, hubId);
  if (settlement.leftEntity !== (left ? entityId : hubId) || settlement.rightEntity !== (left ? hubId : entityId))
    return false;
  const [expected] = compileOps([{ type: 'c2r', tokenId: 1, amount }], left).diffs;
  const [diff] = settlement.diffs;
  return (
    !!expected &&
    !!diff &&
    diff.tokenId === expected.tokenId &&
    diff.collateralDiff === expected.collateralDiff &&
    diff.leftDiff === expected.leftDiff &&
    diff.rightDiff === expected.rightDiff &&
    diff.ondeltaDiff === expected.ondeltaDiff
  );
};

// Classification only makes an attempt wait for its wallet. The journey
// grant cannot authorize a dispute or a standalone reserve exit.
export const readHostedRefundOperation = (batch: JBatch, entityId: string, wallet: string) => {
  if (batchOpCount(batch) !== 1) return undefined;
  const [start] = batch.disputeStarts;
  if (
    start &&
    isLeftEntity(entityId, start.counterentity) &&
    !start.proposerIsLeft &&
    start.starterInitialArguments === '0x' &&
    start.starterCounterArguments === '0x' &&
    start.starterCounterProofCommitment === ZeroHash &&
    start.sig !== '0x'
  )
    return 'refundStart' as const;
  const [final] = batch.disputeFinalizations;
  if (
    final &&
    isLeftEntity(entityId, final.counterentity) &&
    final.startedByLeft &&
    !final.cooperative &&
    !final.proposerIsLeft &&
    final.initialNonce === final.finalNonce &&
    final.sig === '0x' &&
    final.starterArguments === '0x' &&
    final.otherArguments === '0x'
  )
    return 'refundFinalize' as const;
  const [exit] = batch.reserveToExternalToken;
  if (
    exit &&
    exit.tokenId === 1 &&
    exit.amount === hostedDepositAmount &&
    exit.receivingEntity === zeroPadValue(wallet, 32).toLowerCase()
  )
    return 'refundExit' as const;
  return undefined;
};

export const readHostedEvmBatchOperation = (batch: JBatch, entityId: string, wallet: string) => {
  const [exit] = batch.reserveToExternalToken;
  const [settlement] = batch.settlements;
  if (exit && settlement) {
    const hubId = settlement.leftEntity === entityId ? settlement.rightEntity : settlement.leftEntity;
    if (isHostedWithdrawalBatch(batch, entityId, hubId, wallet, exit.amount)) return 'withdrawal' as const;
  }
  if (batchOpCount(batch) !== 1) return undefined;
  if (batch.externalTokenToReserve.length === 1) return 'e2r' as const;
  if (isHostedR2CBatch(batch, entityId)) return 'r2c' as const;
  return readHostedRefundOperation(batch, entityId, wallet);
};
