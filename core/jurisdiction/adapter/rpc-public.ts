/**
 * JAdapter - RPC Implementation
 * Unified adapter for all JSON-RPC backends (anvil, mainnet, testnet)
 *
 * Features:
 *   - Deploy contracts (anvil) or connect to existing (mainnet/testnet)
 *   - Snapshot/revert only when the configured dev RPC explicitly supports it
 *
 * @license AGPL-3.0
 */

import { ethers } from 'ethers';
import { JURISDICTION } from '../../config/constants';
import { createStructuredLogger } from '../../support/logger';
import {
  DisputeEvidenceUnavailableError, isRpcExecutionFailure, isRpcTransportUnavailable, replacedBlockError,
} from '../../protocol/errors/j-adapter-failure';
import type { JBatch } from '../machine/batch';
import { type AuthenticatedReceiptRange, type ReceiptReadProfile } from './receipt-root';
import { type RpcBatchResponse } from './rpc-utils';
import { applyJBlockHeadersIngressTransform } from './watcher';

/**
 * A signed transformer is the dispute program, so finalization forwards every
 * available unit except the contract's bounded per-token settlement reserve and
 * never asks for less than the budget shared with Account proof admission.
 */
export const PROCESS_BATCH_TRANSFORMER_GAS_LIMIT = BigInt(JURISDICTION.PROCESS_BATCH_GAS_LIMIT);

/**
 * The least gas a processBatch may ask for, passed to RpcChainIo.estimateGas.
 * The estimator can succeed on a cheap path that skips the transformer, so one
 * transformer finalization is given the whole admission budget. Admission
 * prices the signed body only: the counterparty also chooses up to 64 KiB of
 * evidence the finalizer must pay to decode, so a larger estimate is still
 * sent, up to the chain's cap (gasLimitWithinCap).
 */
export const processBatchGasFloor = (batch: JBatch): bigint => {
  const transformerFinalizationCount =
    batch.disputeFinalizations.filter(finalization => finalization.finalProofbody.transformers.length > 0).length;
  if (transformerFinalizationCount > 1) {
    throw new Error('J_TRANSFORMER_FINALIZATION_BATCH_LIMIT');
  }
  return transformerFinalizationCount === 1 ? PROCESS_BATCH_TRANSFORMER_GAS_LIMIT : 0n;
};

/**
 * The least gas a reveal may ask for. While somebody holds the same ratio pending, a node estimates a call that finds
 * nothing to raise. If that one is dropped, the reveal has to pay for the slot itself, which takes up to 71 thousand.
 */
export const HASH_LADDER_REVEAL_GAS_FLOOR = 80_000n;

export const rpcLog = createStructuredLogger('jadapter.rpc');

export const resolveWatcherPollToBlock = (
  fromBlock: number,
  safeToBlock: number,
  maxBlocksPerPoll: number = JURISDICTION.J_WATCHER_MAX_BLOCKS_PER_POLL,
): number => {
  if (!Number.isSafeInteger(fromBlock) || fromBlock < 1) {
    throw new Error(`J_WATCHER_FROM_BLOCK_INVALID:${String(fromBlock)}`);
  }
  if (!Number.isSafeInteger(safeToBlock) || safeToBlock < fromBlock) {
    throw new Error(`J_WATCHER_SAFE_TO_BLOCK_INVALID:${String(safeToBlock)}`);
  }
  if (!Number.isSafeInteger(maxBlocksPerPoll) || maxBlocksPerPoll < 1) {
    throw new Error(`J_WATCHER_BLOCK_RANGE_INVALID:${String(maxBlocksPerPoll)}`);
  }
  return Math.min(safeToBlock, fromBlock + maxBlocksPerPoll - 1);
};

/**
 * Verify the receipt/header binding before the determinism harness replaces
 * external chain identities with its recorded ingress. Applying the replay
 * transform first would mix a fresh receipt with a different run's header and,
 * worse, could let a transform disguise an actually inconsistent RPC result.
 */
const assertAuthenticatedWatcherLogHeaders = (
  authenticatedRange: Pick<AuthenticatedReceiptRange, 'headers' | 'logs'>,
): Array<{ jHeight: number; jBlockHash: string }> => {
  const authenticatedHeaders = authenticatedRange.headers.map(({ jHeight, jBlockHash }) => ({
    jHeight,
    jBlockHash,
  }));
  const authenticatedHeaderHashes = new Map(authenticatedHeaders.map(header => [header.jHeight, header.jBlockHash]));
  for (const log of authenticatedRange.logs) {
    const headerHash = authenticatedHeaderHashes.get(log.blockNumber);
    if (headerHash !== log.blockHash.toLowerCase()) {
      throw new Error(
        `J_RECEIPT_LOG_HEADER_MISMATCH:${log.blockNumber}:` +
          `receipt=${log.blockHash}:header=${headerHash ?? 'missing'}`,
      );
    }
  }
  return authenticatedHeaders;
};

export type PreparedAuthenticatedWatcherLog = AuthenticatedReceiptRange['logs'][number];

export const prepareAuthenticatedWatcherIngress = (
  authenticatedRange: AuthenticatedReceiptRange,
  expectedParent?: NonNullable<ReceiptReadProfile['expectedParent']>,
): {
  headers: Array<{ jHeight: number; jBlockHash: string }>;
  logs: PreparedAuthenticatedWatcherLog[];
  tipBlockHash: string;
} => {
  const authenticatedHeaders = assertAuthenticatedWatcherLogHeaders(authenticatedRange);
  const ingressHeaders =
    authenticatedRange.anchor.jHeight === authenticatedHeaders[0]?.jHeight
      ? authenticatedHeaders
      : [
          {
            jHeight: authenticatedRange.anchor.jHeight,
            jBlockHash: authenticatedRange.anchor.jBlockHash,
          },
          ...authenticatedHeaders,
        ];
  const replayHeaders = applyJBlockHeadersIngressTransform(ingressHeaders);
  const replayHashByHeight = new Map(replayHeaders.map(header => [header.jHeight, header.jBlockHash]));
  if (expectedParent) {
    const actual = replayHashByHeight.get(expectedParent.height);
    const expected = expectedParent.hash.toLowerCase();
    if (actual !== expected) {
      throw replacedBlockError(
        expectedParent.finalized ? 'J_RECEIPT_FINALIZED_PARENT_REORG' : null,
        `height=${expectedParent.height}:expected=${expected}:actual=${actual ?? 'missing'}`,
      );
    }
  }
  const headers = authenticatedHeaders.map(({ jHeight }) => {
    const jBlockHash = replayHashByHeight.get(jHeight);
    if (!jBlockHash) throw new Error(`J_AUTHENTICATED_REPLAY_HEADER_MISSING:${jHeight}`);
    return { jHeight, jBlockHash };
  });
  const logs = authenticatedRange.logs.map(log => {
    const blockHash = replayHashByHeight.get(log.blockNumber);
    if (!blockHash) throw new Error(`J_AUTHENTICATED_LOG_REPLAY_HEADER_MISSING:${log.blockNumber}`);
    // Replay replaces ingress identity only after receipt/header authentication.
    return { ...log, blockHash };
  });
  const tipBlockHash = headers.at(-1)?.jBlockHash;
  if (!tipBlockHash) throw new Error('J_AUTHENTICATED_RANGE_TIP_UNAVAILABLE');
  return { headers, logs, tipBlockHash };
};

export const readRequiredRpcBatchBigInt = (
  responses: Map<number, RpcBatchResponse>,
  id: number,
  label: string,
): bigint => {
  const item = responses.get(id);
  if (!item) {
    throw new Error(`EXTERNAL_WALLET_SNAPSHOT_RPC_MISSING:${label}:id=${id}`);
  }
  if (item.error) {
    throw new Error(`EXTERNAL_WALLET_SNAPSHOT_RPC_ERROR:${label}:${item.error.message || 'unknown'}`);
  }
  if (typeof item.result !== 'string') {
    throw new Error(`EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_RESULT:${label}:id=${id}`);
  }
  try {
    return BigInt(item.result);
  } catch {
    throw new Error(`EXTERNAL_WALLET_SNAPSHOT_RPC_INVALID_BIGINT:${label}:id=${id}`);
  }
};

export const readOptionalRpcBatchBigInt = (
  responses: Map<number, RpcBatchResponse>,
  id: number,
  label: string,
): { ok: true; value: bigint } | { ok: false; error: string } => {
  try {
    return { ok: true, value: readRequiredRpcBatchBigInt(responses, id, label) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

export type ExternalWalletTrackedOwnerCursor = {
  entityId: string;
  watchAfterBlock: number;
  balanceAfterBlockByToken: Map<string, number>;
  allowanceAfterBlockByKey: Map<string, number>;
};

const normalizeTrackedKey = (value: unknown): string =>
  String(value || '')
    .trim()
    .toLowerCase();

export const rpcErrorText = (error: unknown): string => {
  if (error instanceof Error) {
    const err = error as Error & {
      code?: unknown;
      shortMessage?: unknown;
      info?: unknown;
      cause?: unknown;
    };
    return [err.message, err.code, err.shortMessage, err.info, err.cause]
      .map(value => {
        try {
          return typeof value === 'string' ? value : JSON.stringify(value);
        } catch {
          return String(value);
        }
      })
      .filter(Boolean)
      .join(' ');
  }
  return String(error);
};

export type RevertDecodeLogger = {
  warn(event: string, details: Record<string, unknown>): void;
};

export const decodeStandardSolidityRevertData = (revertData: string, log: RevertDecodeLogger = rpcLog): string => {
  const selector = revertData.slice(0, 10);
  const payloadBytes = Math.max(0, Math.floor((revertData.length - 2) / 2));
  try {
    if (selector === '0x08c379a0') {
      const [reason] = ethers.AbiCoder.defaultAbiCoder().decode(['string'], `0x${revertData.slice(10)}`);
      return ` reason="${String(reason)}"`;
    }
    if (selector === '0x4e487b71') {
      const [panicCode] = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], `0x${revertData.slice(10)}`);
      return ` panic=0x${BigInt(panicCode).toString(16)}`;
    }
    return '';
  } catch (error) {
    log.warn(selector === '0x08c379a0' ? 'revert.error_string_decode_failed' : 'revert.panic_decode_failed', {
      selector,
      payloadBytes,
      error: rpcErrorText(error),
    });
    return '';
  }
};

// Ethers names its own transport failures. UNKNOWN_ERROR is a JSON-RPC error that is not a revert: a throttle, a block
// that the node does not serve yet. A revert is CALL_EXCEPTION.
const UNANSWERED_ETHERS_CODES: ReadonlySet<unknown> = new Set(['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'UNKNOWN_ERROR']);
// Failures of fetch itself carry only text, and each JavaScript engine has its own.
const FAILED_FETCH =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|Failed to fetch|NetworkError|Load failed|JSON input|not valid JSON/i;

/** The node gave no usable answer: read again. Everything else is a fault that stops the caller. */
export const isTransientRpcUnavailableError = (error: unknown): boolean => {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth += 1) {
    const code = (current as { code?: unknown }).code;
    // Whatever words the node chose, it did not show the evidence of a dispute.
    if (current instanceof DisputeEvidenceUnavailableError) return true;
    if (isRpcExecutionFailure(current)) return false;
    if (code === 'CALL_EXCEPTION') return true;
    if (code === 'BAD_DATA' && /missing response for request/i.test(current.message)) return true;
    if (UNANSWERED_ETHERS_CODES.has(code)) return true;
  }
  return isRpcTransportUnavailable(error) || FAILED_FETCH.test(rpcErrorText(error));
};

export const shouldEmitExternalWalletBalanceDelta = (
  tracked: Pick<ExternalWalletTrackedOwnerCursor, 'watchAfterBlock' | 'balanceAfterBlockByToken'>,
  tokenAddress: string,
  blockNumber: number,
): boolean => {
  const normalizedToken = normalizeTrackedKey(tokenAddress);
  if (!normalizedToken || !tracked.balanceAfterBlockByToken.has(normalizedToken)) return false;
  const baselineBlock = tracked.balanceAfterBlockByToken.get(normalizedToken) ?? 0;
  return blockNumber > Math.max(baselineBlock, tracked.watchAfterBlock || 0);
};

export const shouldEmitExternalWalletAllowanceDelta = (
  tracked: Pick<ExternalWalletTrackedOwnerCursor, 'watchAfterBlock' | 'allowanceAfterBlockByKey'>,
  tokenAddress: string,
  spender: string,
  blockNumber: number,
): boolean => {
  const normalizedToken = normalizeTrackedKey(tokenAddress);
  const normalizedSpender = normalizeTrackedKey(spender);
  if (!normalizedToken || !normalizedSpender) return false;
  const key = `${normalizedToken}:${normalizedSpender}`;
  if (!tracked.allowanceAfterBlockByKey.has(key)) return false;
  const baselineBlock = tracked.allowanceAfterBlockByKey.get(key) ?? 0;
  return blockNumber > Math.max(baselineBlock, tracked.watchAfterBlock || 0);
};

export type ApprovalReceiptLog = {
  address?: string;
  topics: readonly string[];
  data: string;
  index?: number;
  logIndex?: number;
};

const approvalEventInterface = new ethers.Interface([
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
]);
const approvalEventFragment = approvalEventInterface.getEvent('Approval');
if (!approvalEventFragment) throw new Error('APPROVAL_EVENT_FRAGMENT_MISSING');

export const resolveApprovalReceiptLogIndex = (params: {
  receiptHash: string;
  logs: readonly ApprovalReceiptLog[];
  tokenAddress: string;
  owner: string;
  spender: string;
  allowance: bigint;
}): number => {
  const tokenAddress = ethers.getAddress(params.tokenAddress).toLowerCase();
  const owner = ethers.getAddress(params.owner).toLowerCase();
  const spender = ethers.getAddress(params.spender).toLowerCase();
  const matchingIndices: number[] = [];

  for (const log of params.logs) {
    if (String(log.address || '').toLowerCase() !== tokenAddress) continue;
    if (String(log.topics[0] || '').toLowerCase() !== approvalEventFragment.topicHash.toLowerCase()) continue;
    const parsed = approvalEventInterface.parseLog({ topics: [...log.topics], data: log.data });
    if (!parsed) throw new Error(`APPROVAL_EVENT_DECODE_FAILED:${params.receiptHash}`);
    if (
      ethers.getAddress(String(parsed.args[0])).toLowerCase() !== owner ||
      ethers.getAddress(String(parsed.args[1])).toLowerCase() !== spender ||
      BigInt(parsed.args[2]) !== params.allowance
    )
      continue;
    if (log.index !== undefined && log.logIndex !== undefined && log.index !== log.logIndex) {
      throw new Error(
        `APPROVAL_EVENT_LOG_INDEX_MISMATCH:${params.receiptHash}` +
          `:index=${String(log.index)}:logIndex=${String(log.logIndex)}`,
      );
    }
    const logIndex = log.index ?? log.logIndex;
    if (!Number.isSafeInteger(logIndex) || Number(logIndex) < 0) {
      throw new Error(`APPROVAL_EVENT_LOG_INDEX_INVALID:${params.receiptHash}:${String(logIndex)}`);
    }
    matchingIndices.push(Number(logIndex));
  }
  const [firstMatch] = matchingIndices;
  if (matchingIndices.length !== 1 || firstMatch === undefined) {
    throw new Error(`APPROVAL_EVENT_MATCH_COUNT_INVALID:${params.receiptHash}:${matchingIndices.length}`);
  }
  return firstMatch;
};

/**
 * Create RPC adapter - works with any JSON-RPC provider
 *
 * Modes:
 *   - anvil/rpc with no fromReplica: Deploys fresh contracts
 *   - rpc with fromReplica: Connects to existing contracts
 */
