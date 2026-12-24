import { toEntityId } from '../../../protocol/identity';
import { ethers } from 'ethers';

import type { JEvent } from '../types';
import { OWN_NODE, readLogPages, type LogPageWidths } from '../receipt/log-pages';
import type { RpcBatchSend } from '../rpc-utils';
import { normalizeReceiptHash, parseReceiptQuantity, type CanonicalRpcLog } from '../../machine/receipt-codec';
import type { RpcContractStack } from './rpc-contract-stack';
import { extractCanonicalDepositoryEventArgs, validateDisputeFinalizationLog } from '../../machine/events/depository-event-codec';
import { RpcTransportUnavailableError } from '../../../protocol/errors/j-adapter-failure';
import { computeAccountKey } from '../events/contract-codec';

/** Together 10,000 blocks or more on a node that answers 200 at a time: a halved width stays above 100. */
const MAX_LOG_PAGES = 100;

type LogReading = { send: RpcBatchSend; widths: LogPageWidths };
type ReceiptLog = { topics: string[]; data: string; blockNumber: number; blockHash: string; transactionHash: string; index: number };

type DisputeFinalizationReceipt = {
  blockNumber: number;
  transactionHash: string;
};

export type RpcReceiptReaders = {
  readEntityRegistryActionReceipt(entityId: string, actionNonce: bigint): Promise<JEvent | null>;
  hasProcessedBatch(entityId: string, batchHash: string, entityNonce: bigint): Promise<boolean>;
  readDisputeFinalizationReceipt(
    entityId: string,
    counterentity: string,
    initialNonce: bigint,
    initialProofbodyHash: string,
  ): Promise<DisputeFinalizationReceipt | null>;
};

const readLogs = async (
  { send }: LogReading,
  filter: { address: string; topics: Array<string | string[]> },
  fromBlock: number,
  toBlock: number,
): Promise<ReceiptLog[]> => {
  const [logs] = await send([{
    method: 'eth_getLogs',
    params: [{ ...filter, fromBlock: ethers.toQuantity(fromBlock), toBlock: ethers.toQuantity(toBlock) }],
  }]);
  if (!Array.isArray(logs)) throw new RpcTransportUnavailableError('RECEIPT_LOGS_INVALID');
  return (logs as CanonicalRpcLog[]).map(log => ({
    topics: [...log.topics],
    data: log.data,
    blockNumber: Number(parseReceiptQuantity(log.blockNumber, 'LOG_BLOCK_NUMBER')),
    blockHash: normalizeReceiptHash(log.blockHash, 'LOG_BLOCK_HASH'),
    transactionHash: normalizeReceiptHash(log.transactionHash, 'LOG_TRANSACTION_HASH'),
    index: Number(parseReceiptQuantity(log.logIndex ?? log.index, 'LOG_INDEX')),
  }));
};

/**
 * Newest matching log. The pages are the watcher's, one at a time and counted
 * from the head downwards. Callers first prove from contract state that the nonce was consumed, so
 * the log is normally in the first pages. An older one is an unknown outcome:
 * the submission stays retryable until the watcher authenticates the event.
 */
const findNewestLog = async (
  provider: ethers.JsonRpcProvider,
  reading: LogReading,
  stack: RpcContractStack,
  filter: { address: string; topics: Array<string | string[]> },
  matches: (log: ReceiptLog) => boolean = () => true,
): Promise<ReceiptLog | null> => {
  const head = await provider.getBlockNumber();
  const blocks = head - Math.max(0, stack.entityRegistryDeploymentBlock) + 1;
  let seen = 0;
  for (let page = 0; page < MAX_LOG_PAGES && seen < blocks; page += 1) {
    const { through, pages } = await readLogPages(reading.widths, OWN_NODE, seen + 1, blocks,
      (near, far) => readLogs(reading, filter, head - far + 1, head - near + 1), { maxPages: 1 });
    const found = pages.flat().filter(matches);
    if (found.length > 1) throw new Error(`RECEIPT_LOG_DUPLICATE:${filter.topics.join(':')}`);
    if (found[0]) return found[0];
    seen = through;
  }
  if (seen >= blocks) return null;
  throw new RpcTransportUnavailableError(`RECEIPT_LOG_BEYOND_LOOKBACK:${head - seen}`);
};

export const createRpcReceiptReaders = (
  provider: ethers.JsonRpcProvider,
  stack: RpcContractStack,
  reading: LogReading,
): RpcReceiptReaders => ({
  async readEntityRegistryActionReceipt(entityId, actionNonce) {
    const normalizedEntityId = toEntityId(entityId);
    if (actionNonce <= 0n || actionNonce > ethers.MaxUint256) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_NONCE_INVALID:${actionNonce.toString()}`);
    }
    const log = await findNewestLog(provider, reading, stack, {
      address: await stack.getEntityRegistryAddress(),
      topics: [
        (['EntityRegistryActionExecuted', 'EntityRegistryActionCancelled'] as const)
          .map(eventName => stack.entityRegistry.interface.getEvent(eventName).topicHash),
        ethers.zeroPadValue(normalizedEntityId, 32),
        ethers.zeroPadValue(ethers.toBeHex(actionNonce), 32),
      ],
    });
    if (!log) return null;
    const parsed = stack.entityRegistry.interface.parseLog({ topics: [...log.topics], data: log.data });
    if (!parsed || (parsed.name !== 'EntityRegistryActionExecuted' && parsed.name !== 'EntityRegistryActionCancelled')) {
      throw new Error(`ENTITY_REGISTRY_ACTION_RECEIPT_DECODE_FAILED:${log.transactionHash}`);
    }
    return {
      name: parsed.name,
      args: Object.fromEntries(parsed.fragment.inputs.map((input, index) => [input.name, parsed.args[index]])),
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
      logIndex: log.index,
    };
  },

  async hasProcessedBatch(entityId, batchHash, entityNonce) {
    const normalizedEntityId = toEntityId(entityId);
    if (!ethers.isHexString(batchHash, 32)) throw new Error(`HANKO_BATCH_RECEIPT_HASH_INVALID:${batchHash}`);
    if (entityNonce <= 0n || entityNonce > ethers.MaxUint256) {
      throw new Error(`HANKO_BATCH_RECEIPT_NONCE_INVALID:${entityNonce.toString()}`);
    }
    const event = stack.depository.interface.getEvent('HankoBatchProcessed');
    if (!event) throw new Error('HANKO_BATCH_EVENT_ABI_MISSING');
    if (await stack.depository.entityNonces(normalizedEntityId) < entityNonce) return false;
    const log = await findNewestLog(provider, reading, stack, {
      address: await stack.getDepositoryAddress(),
      topics: [event.topicHash, ethers.zeroPadValue(normalizedEntityId, 32)],
    }, candidate => BigInt(stack.depository.interface.parseLog(candidate)?.args['nonce'] ?? 0n) === entityNonce);
    // The contract consumed this nonce, so a missing log is an incomplete read.
    if (!log) throw new RpcTransportUnavailableError(`HANKO_BATCH_RECEIPT_NOT_VISIBLE:${normalizedEntityId}:${entityNonce}`);
    return log.topics[2]?.toLowerCase() === batchHash.toLowerCase();
  },

  async readDisputeFinalizationReceipt(entityId, counterentity, initialNonce, initialProofbodyHash) {
    const entity = toEntityId(entityId);
    const counter = toEntityId(counterentity);
    if (initialNonce < 0n || initialNonce > ethers.MaxUint256) {
      throw new Error(`DISPUTE_FINALIZATION_RECEIPT_NONCE_INVALID:${initialNonce.toString()}`);
    }
    if (!ethers.isHexString(initialProofbodyHash, 32)) {
      throw new Error(`DISPUTE_FINALIZATION_RECEIPT_PROOFBODY_HASH_INVALID:${initialProofbodyHash}`);
    }
    const event = stack.depository.interface.getEvent('DisputeFinalized');
    if (!event) throw new Error('DISPUTE_FINALIZATION_EVENT_ABI_MISSING');
    const account = await stack.depository._accounts(computeAccountKey(entity, counter));
    if (account.nonce < initialNonce) return null;
    const pair = [ethers.zeroPadValue(entity, 32), ethers.zeroPadValue(counter, 32)];
    const log = await findNewestLog(provider, reading, stack, {
      address: await stack.getDepositoryAddress(),
      topics: [event.topicHash, pair, pair, ethers.zeroPadValue(ethers.toBeHex(initialNonce), 32)],
    });
    if (!log) return null;
    const parsed = stack.depository.interface.parseLog({ topics: [...log.topics], data: log.data });
    if (!parsed || parsed.name !== 'DisputeFinalized') {
      throw new Error(`DISPUTE_FINALIZATION_RECEIPT_DECODE_FAILED:${log.transactionHash}`);
    }
    const args = extractCanonicalDepositoryEventArgs(parsed);
    const evidence = validateDisputeFinalizationLog(args);
    if (
      String(args['initialNonce']) !== initialNonce.toString() ||
      evidence.initialProofbodyHash.toLowerCase() !== initialProofbodyHash.toLowerCase()
    ) return null;
    return {
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
    };
  },
});
