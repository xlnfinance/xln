import { Depository__factory, ERC20Mock__factory } from '../../../../../jurisdictions/typechain-types';
import { computeAccountKey } from '../../../../jurisdiction/adapter/events/contract-codec';
import { batchOpCount, decodeJBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { getRuntimeWalDb, tryOpenRuntimeWalDb } from '../../../../runtime';
import { isHostedWithdrawalBatch } from '../../../../runtime/j-submit/evm/hosted-wallet-batch';
import type { RuntimeReplica } from '../../../../runtime/types';
import { evmAttemptSlot, readEvmAttemptHistory } from '../../../../storage/queries/evm-attempts';
import { withStorageConsistentRead } from '../../../../storage/runtime-dbs';
import { receiptFields } from '../../../../scenarios/usdc-poc/evidence';
import { pocMinimumPayout } from '../../../../scenarios/usdc-poc/journey/payout-terms';
import { requireTokenTransfer } from '../../../../scenarios/usdc-poc/target-evidence';
import { holdJourney, sourceAmount } from '../journey/market';
import { readBatchReceipt } from '../r2c/status';
import type { PayoutContext } from './context';
import { readMinedWithdrawal, readPayoutLogs } from './logs';

const abi = Depository__factory.createInterface();
const processed = abi.getEvent('HankoBatchProcessed');

const coverAmount = (batch: JBatch, target: PayoutContext['target']) => {
  const [op] = batch.reserveToCollateral;
  const pair = op?.pairs[0];
  return batchOpCount(batch) === 1 && op?.receivingEntity === target.hubEntityId && op.tokenId === 1 &&
    op.pairs.length === 1 && pair?.entity === target.entityId ? pair.amount : null;
};

const readPayoutBatches = async (
  target: PayoutContext['target'], entityId: string, payer: string,
  fromBlock = target.replica.state.config.jurisdiction?.entityProviderDeploymentBlock ?? 0,
) => {
  const { provider, depositoryAddress } = target;
  const logs = await readPayoutLogs(provider, payer, depositoryAddress, [processed.topicHash, entityId],
    fromBlock, target.replica.state.lastFinalizedJHeight);
  const result = await Promise.all(logs.map(async ({ transactionHash }) => {
    const tx = await provider.getTransaction(transactionHash);
    if (!tx) return holdJourney('HOSTED_PAYOUT_BATCH_TRANSACTION_UNAVAILABLE');
    if (tx.from.toLowerCase() !== payer || tx.to?.toLowerCase() !== depositoryAddress.toLowerCase()) return null;
    const parsed = abi.parseTransaction({ data: tx.data, value: tx.value });
    if (parsed?.name !== 'processBatch') return null;
    const { batch } = decodeJBatch(parsed.args[0]);
    return { tx, batch };
  }));
  return result.filter(entry => entry !== null);
};

export const readCoverReceipt = async (target: PayoutContext['target'], gross: bigint) => {
  const entries = await readPayoutBatches(target, target.hubEntityId, target.hubSigner);
  const matches = entries.flatMap(entry => {
    const amount = coverAmount(entry.batch, target);
    return amount !== null && amount >= pocMinimumPayout && amount < gross ? [{ ...entry, amount }] : [];
  });
  if (matches.length > 1) return holdJourney('HOSTED_PAYOUT_COVER_CONFLICT');
  const [entry] = matches;
  if (!entry) return null;
  const receipt = await readBatchReceipt(target.provider, target.hubSigner, { ...target, entityId: target.hubEntityId },
    entry.tx.hash, batch => coverAmount(batch, target) === entry.amount);
  if (!receipt || receipt.status !== 1) return holdJourney('HOSTED_PAYOUT_COVER_RECEIPT_INVALID');
  const depository = Depository__factory.connect(target.depositoryAddress, target.provider);
  const key = computeAccountKey(target.entityId, target.hubEntityId);
  const accounting = await depository._collaterals(key, 1, { blockTag: receipt.blockNumber });
  if (accounting.collateral !== entry.amount) return holdJourney('HOSTED_PAYOUT_COVER_CHAIN_ACCOUNTING_MISMATCH');
  return { ...receipt, amount: entry.amount, payer: target.hubSigner };
};

const requireWithdrawalWal = async (env: RuntimeReplica, chainId: number, wallet: string, nonce: number, hash: string) => {
  if (!await tryOpenRuntimeWalDb(env)) return holdJourney('HOSTED_PAYOUT_WAL_REQUIRED');
  const slot = evmAttemptSlot(chainId, wallet, nonce);
  const hashes = new Map<string, string[]>();
  const complete = await withStorageConsistentRead(env, () => readEvmAttemptHistory(getRuntimeWalDb(env), new Set([slot]), hashes));
  const attempts = hashes.get(slot);
  if (!complete || attempts?.length !== 1 || attempts[0] !== hash) return holdJourney('HOSTED_PAYOUT_WAL_RECEIPT_MISMATCH');
};

export const readWithdrawalReceipt = async (
  env: RuntimeReplica, target: PayoutContext['target'], wallet: string, cover: { amount: bigint; blockNumber: number },
) => {
  const { amount } = cover;
  const match = (batch: JBatch) => isHostedWithdrawalBatch(batch, target.entityId, target.hubEntityId, wallet, amount);
  const entries = (await readPayoutBatches(target, target.entityId, wallet, cover.blockNumber)).filter(entry => match(entry.batch));
  if (entries.length > 1) return holdJourney('HOSTED_PAYOUT_WITHDRAWAL_CONFLICT');
  const [entry] = entries;
  if (!entry) return null;
  const { provider, chainId, depositoryAddress, token } = target;
  const fields = await readBatchReceipt(provider, wallet, target, entry.tx.hash, match);
  if (!fields || fields.status !== 1) return holdJourney('HOSTED_PAYOUT_WITHDRAWAL_RECEIPT_INVALID');
  await requireWithdrawalWal(env, chainId, wallet, entry.tx.nonce, entry.tx.hash);
  const receipt = await readMinedWithdrawal(provider, wallet, entry.tx, fields.blockNumber);
  requireTokenTransfer({ receipts: [receiptFields({ transaction: entry.tx, receipt })] },
    { token: token.address, from: depositoryAddress, to: wallet, amount });
  const contract = ERC20Mock__factory.connect(token.address, provider);
  const [before, after] = await Promise.all([
    contract.balanceOf(wallet, { blockTag: receipt.blockNumber - 1 }),
    contract.balanceOf(wallet, { blockTag: receipt.blockNumber }),
  ]);
  if (after - before !== amount || sourceAmount - amount > 150_000n)
    return holdJourney('HOSTED_PAYOUT_BALANCE_MISMATCH');
  return { ...fields, payer: wallet, amount, balanceIncrease: after - before };
};
