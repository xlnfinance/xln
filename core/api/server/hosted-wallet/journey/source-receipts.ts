import { isHexString, toQuantity, type JsonRpcProvider } from 'ethers';
import { sendRpcBatch } from '../../../../jurisdiction/adapter/rpc-utils';
import { parseReceiptQuantity } from '../../../../jurisdiction/machine/receipt-codec';
import { requireBoundaryRecord } from '../../../../protocol/boundary-validation';
import type { RuntimeReplica } from '../../../../runtime/types';
import { readHostedApprovalCandidate } from '../payout/status';
import { readHostedR2CStatus, readReceiptBlockHash } from '../r2c/status';
import { journeyLegView, type JourneyViewLeg } from './market';

const readBlockHashes = async (provider: JsonRpcProvider, approvalHeight: number, depositHeight: number) => {
  const calls = [...new Set([approvalHeight, depositHeight])].map(height => ({
    id: height, jsonrpc: '2.0' as const, method: 'eth_getBlockByNumber', params: [toQuantity(height), false],
  }));
  const replies = await sendRpcBatch(provider._getConnection().url, calls);
  const readHash = (height: number): string | null => {
    const reply = replies.get(height);
    if (!reply) throw new Error(`HOSTED_RECEIPT_BLOCK_REPLY_MISSING:${height}`);
    if (reply.error) throw new Error(`HOSTED_RECEIPT_BLOCK_READ_FAILED:${height}:${reply.error.code ?? 'unknown'}`);
    if (reply.result === null) return null;
    const block = requireBoundaryRecord(reply.result, 'HOSTED_RECEIPT_BLOCK_INVALID');
    if (parseReceiptQuantity(block['number'], 'HEADER_BLOCK_NUMBER') !== BigInt(height)) {
      throw new Error(`HOSTED_RECEIPT_BLOCK_HEIGHT_MISMATCH:${height}`);
    }
    const hash = block['hash'];
    if (hash === null) return null;
    if (typeof hash !== 'string' || !isHexString(hash, 32)) throw new Error(`HOSTED_RECEIPT_BLOCK_HASH_INVALID:${height}`);
    return hash;
  };
  return [readHash(approvalHeight), readHash(depositHeight)] as const;
};

export const readJourneySourceReceipts = async (env: RuntimeReplica, wallet: string, runId: string, source: JourneyViewLeg) => {
  const approvalCandidate = readHostedApprovalCandidate(env, wallet, runId, source);
  let approvalBlockHash: string | null | undefined;
  const [r2c, candidate] = await Promise.all([
    readHostedR2CStatus(env, wallet, runId, journeyLegView(source), async (provider, height) => {
      const approve = await approvalCandidate;
      if (!approve || approvalBlockHash !== undefined || provider !== source.provider) {
        return readReceiptBlockHash(provider, height);
      }
      // Only pair the first matching deposit receipt with approve. If its block is
      // orphaned, each subsequent retained attempt still needs its own live check.
      const [approveHash, depositHash] = await readBlockHashes(source.provider, approve.blockNumber, height);
      approvalBlockHash = approveHash;
      return depositHash;
    }),
    approvalCandidate,
  ]);
  if (!candidate) return { r2c, approval: null };
  const blockHash = approvalBlockHash === undefined
    ? await readReceiptBlockHash(source.provider, candidate.blockNumber)
    : approvalBlockHash;
  const { hash, blockNumber, status } = candidate;
  return { r2c, approval: blockHash === candidate.blockHash ? { hash, blockNumber, status } : null };
};
