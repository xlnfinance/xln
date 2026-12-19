import { Transaction, type JsonRpcApiProvider } from 'ethers';
import { Depository__factory } from '../../../../../jurisdictions/typechain-types';
import type { EntityReplica } from '../../../../entity/types';
import { batchOpCount, computeBatchHankoHash, decodeJBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { getRuntimeWalDb, tryOpenRuntimeWalDb } from '../../../../runtime';
import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import { hostedDepositAmount, isHostedR2CBatch } from '../../../../runtime/j-submit/evm/hosted-wallet-batch';
import { readEvmWalletApproval } from '../../../../runtime/j-submit/evm/wallet-approval';
import { getLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../../runtime/types';
import { runOrderId } from '../../../../scenarios/usdc-poc/journey/context';
import { requireExactBoundaryKeys } from '../../../../protocol/boundary-validation';
import { evmAttemptSlot, readEvmAttemptHistory } from '../../../../storage/queries/evm-attempts';
import { withStorageConsistentRead } from '../../../../storage/runtime-dbs';
import { findHostedIngressAttempts, resolveHostedE2RRpc } from '../e2r-wire';
import { requireHostedWalletHash } from '../command';
import { hostedR2CPosition, readHostedR2CCounterparty } from './batch';
import { HostedWalletRequestError, type Session } from '../session';

type Source = Readonly<{
  entityId: string; chainId: number; hubEntityId: string; tokenId: number;
  depositoryAddress: string; tokenAddress: string;
}>;

const depository = Depository__factory.createInterface();

const resolveSource = (env: RuntimeReplica, wallet: string, source: Source) => {
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === source.entityId &&
    entry.chainId === source.chainId && entry.depositoryAddress.toLowerCase() === source.depositoryAddress.toLowerCase());
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  return binding.replica;
};

type ReadReceiptBlockHash = (provider: JsonRpcApiProvider, height: number) => Promise<string | null>;

export const readReceiptBlockHash: ReadReceiptBlockHash = async (provider, height) =>
  (await provider.getBlock(height))?.hash ?? null;

export const readBatchReceipt = async (
  provider: JsonRpcApiProvider, wallet: string, source: Pick<Source, 'chainId' | 'depositoryAddress' | 'entityId'>, hash: string, match: (batch: JBatch) => boolean,
  readBlockHash = readReceiptBlockHash,
) => {
  const [transaction, receipt] = await Promise.all([provider.getTransaction(hash), provider.getTransactionReceipt(hash)]);
  if (!transaction || transaction.hash !== hash || transaction.from.toLowerCase() !== wallet ||
    transaction.to?.toLowerCase() !== source.depositoryAddress.toLowerCase() ||
    transaction.chainId !== BigInt(source.chainId)) return null;
  const parsed = depository.parseTransaction({ data: transaction.data, value: transaction.value });
  if (parsed?.name !== 'processBatch' || transaction.value !== 0n) return null;
  const [encoded, , nonce] = parsed.args.toArray();
  const { entityId, batch } = decodeJBatch(encoded);
  if (entityId !== source.entityId || !match(batch)) return null;
  if (!receipt || receipt.hash !== hash) return null;
  if ((await readBlockHash(provider, receipt.blockNumber)) !== receipt.blockHash) return null;
  if (receipt.status !== 1) return { hash, status: receipt.status, blockNumber: receipt.blockNumber };
  const digest = computeBatchHankoHash(BigInt(source.chainId), source.depositoryAddress, encoded, nonce);
  const processed = receipt.logs.some(log => log.address.toLowerCase() === source.depositoryAddress.toLowerCase() &&
    depository.parseLog(log)?.name === 'HankoBatchProcessed' && log.topics[1] === entityId && log.topics[2] === digest);
  if (!processed) throw new HostedWalletRequestError(409, 'HOSTED_J_BATCH_RECEIPT_MISMATCH');
  return { hash, status: receipt.status, blockNumber: receipt.blockNumber };
};

const recordedIngressHashes = async (
  env: RuntimeReplica, wallet: string, runId: string, source: Source, offset: number,
) => {
  const approval = readEvmWalletApproval(env, source.chainId);
  if (!approval || approval.hosted?.runId !== runId || approval.hosted.entityId !== source.entityId ||
    approval.payer !== wallet || approval.token !== source.tokenAddress.toLowerCase() ||
    approval.spender !== source.depositoryAddress.toLowerCase() || approval.amount !== hostedDepositAmount) return [];
  if (!await tryOpenRuntimeWalDb(env)) return [];
  const slot = evmAttemptSlot(source.chainId, wallet, approval.nonce + offset);
  const hashes = new Map<string, string[]>();
  const complete = await withStorageConsistentRead(env, () => readEvmAttemptHistory(getRuntimeWalDb(env), new Set([slot]), hashes));
  if (!complete) throw new HostedWalletRequestError(503, 'HOSTED_INGRESS_RECEIPT_LOOKUP_PENDING');
  return hashes.get(slot) ?? [];
};

const readIngressReceipt = async (
  env: RuntimeReplica, wallet: string, runId: string, source: Source, offset: number, match: (batch: JBatch) => boolean,
  readBlockHash?: ReadReceiptBlockHash,
) => {
  const hashes = await recordedIngressHashes(env, wallet, runId, source, offset);
  if (!hashes.length) return null;
  const provider = resolveHostedE2RRpc(env, wallet, source.chainId);
  for (const hash of hashes) {
    const receipt = await readBatchReceipt(provider, wallet, source, hash, match, readBlockHash);
    if (receipt) return receipt;
  }
  return null;
};

const readHostedDepositReceipt = (
  env: RuntimeReplica, wallet: string, runId: string, source: Source, readBlockHash?: ReadReceiptBlockHash,
) =>
  readIngressReceipt(env, wallet, runId, source, 1, batch => {
    const [deposit] = batch.externalTokenToReserve;
    return batchOpCount(batch) === 1 && deposit?.entity === source.entityId && deposit.internalTokenId === source.tokenId &&
      deposit.contractAddress.toLowerCase() === source.tokenAddress.toLowerCase() && deposit.amount === hostedDepositAmount;
  }, readBlockHash);

export const requireHostedCertifiedDeposit = async (env: RuntimeReplica, wallet: string, runId: string, source: Source) => {
  const replica = resolveSource(env, wallet, source);
  const receipt = await readHostedDepositReceipt(env, wallet, runId, source);
  if (receipt?.status !== 1 || replica.state.lastFinalizedJHeight < receipt.blockNumber)
    throw new HostedWalletRequestError(409, 'HOSTED_R2C_DEPOSIT_NOT_CERTIFIED');
};

const positionStatus = (
  replica: EntityReplica, position: ReturnType<typeof hostedR2CPosition>, receipt: Awaited<ReturnType<typeof readIngressReceipt>>,
) => {
  if (!receipt) return 'awaitingPublication';
  if (receipt.status !== 1) return 'reverted';
  if (replica.state.lastFinalizedJHeight < receipt.blockNumber) return 'awaitingCertification';
  if (!position.ready || position.collateral !== hostedDepositAmount ||
    (position.account?.state.lastFinalizedJHeight ?? 0) < receipt.blockNumber) return 'awaitingAccount';
  return 'certified';
};

export const readHostedR2CStatus = async (
  env: RuntimeReplica, wallet: string, runId: string, source: Source, readDepositBlockHash?: ReadReceiptBlockHash,
) => {
  const replica = resolveSource(env, wallet, source);
  const position = hostedR2CPosition(replica, source.hubEntityId, source.tokenId);
  const route = replica.state.crossJurisdictionSwaps?.get(runOrderId(source.entityId, runId));
  const consumed = route?.status === 'settled' && route.source.counterpartyEntityId === source.hubEntityId &&
    route.source.tokenId === source.tokenId && route.source.amount === hostedDepositAmount;
  const match = (batch: JBatch) => isHostedR2CBatch(batch, source.entityId, source.hubEntityId, source.tokenId);
  const sent = replica.state.jBatchState?.sentBatch;
  const pending = findHostedIngressAttempts(env, wallet, source.chainId).find(row =>
    row.operation === 'r2c' && row.entityId === source.entityId && match(row.batch));
  const deposit = await readHostedDepositReceipt(env, wallet, runId, source, readDepositBlockHash);
  const depositCertified = deposit?.status === 1 && replica.state.lastFinalizedJHeight >= deposit.blockNumber;
  const receipt = depositCertified
    ? await readIngressReceipt(env, wallet, runId, source, 2, match) : null;
  const status = consumed && receipt?.status === 1 ? 'spent' : receipt || (sent && match(sent.batch)) || pending
    ? positionStatus(replica, position, receipt) : 'awaitingR2C';
  return {
    runId, status, receipt, reserve: position.reserve, collateral: position.collateral,
    depositCertified, deposit,
    certifiedThroughHeight: replica.state.lastFinalizedJHeight,
    accountHeight: position.account?.currentHeight,
    accountFrameHash: position.account?.currentFrame.stateHash,
    wireHash: pending?.attempt.rawTransaction ? Transaction.from(pending.attempt.rawTransaction).hash : receipt?.hash,
  };
};

export const requireHostedR2C = async (env: RuntimeReplica, wallet: string, runId: string, source: Source) => {
  const state = await readHostedR2CStatus(env, wallet, runId, source);
  if (state.status !== 'certified') throw new HostedWalletRequestError(409, 'HOSTED_CROSS_J_R2C_NOT_CERTIFIED');
};

export const hostedR2CStatus = async (
  env: RuntimeReplica, wallet: string, runId: string, session: Session, body: Record<string, unknown>,
) => {
  try { requireExactBoundaryKeys(body, ['entityId', 'counterpartyId'], [], 'HOSTED_R2C_STATUS_FIELDS_INVALID'); }
  catch { throw new HostedWalletRequestError(400, 'HOSTED_R2C_STATUS_FIELDS_INVALID'); }
  const entityId = requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID');
  const hubEntityId = readHostedR2CCounterparty(body);
  const binding = getHostedWalletBindings(env, wallet).find(entry => entry.entityId === entityId &&
    entry.chainId === session.chainId && entry.boardWeight === 1n);
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const adapter = getLiveJAdapter(env, binding.jurisdictionName);
  const token = (await adapter?.getTokenRegistry())?.find(row => row.tokenId === 1 && row.tokenType === 0 &&
    row.symbol === 'USDC' && row.decimals === 6);
  if (!token) throw new HostedWalletRequestError(503, 'HOSTED_R2C_TOKEN_NOT_REGISTERED');
  return readHostedR2CStatus(env, wallet, runId, { ...binding, hubEntityId, tokenId: token.tokenId, tokenAddress: token.address });
};
