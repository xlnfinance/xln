import type { JAdapterFailure, JAdapterFailureCategory } from '../../types/jurisdiction-runtime';
import { FailureDispositionError } from './failure-taxonomy';

/** The locally returned broadcast identity survives receipt transport failure. */
export class JBroadcastReceiptError extends Error {
  constructor(readonly transactionHash: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (!/^0x[0-9a-fA-F]{64}$/.test(transactionHash)) throw new Error('J_BROADCAST_HASH_INVALID');
  }
}

/**
 * A node gave no usable answer: an outage, a timeout, any HTTP error, a body that is not JSON-RPC, a block that it does
 * not serve yet or a chain tip that moved between two reads. A watcher reads the same range again. Only bytes that
 * contradict authenticated history stop it: one bad node must not take down a Runtime that serves other chains.
 */
export class RpcTransportUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RpcTransportUnavailableError';
  }
}

/** The node answered this one call with a JSON-RPC error, or with more logs than one page may hold. Providers throttle
 * the first way under HTTP 200. */
export class RpcAnswerError extends RpcTransportUnavailableError {}

/**
 * The node answered for another state or block than the asked one, as a server that is behind or on another fork does.
 * The answer is never used. The watcher asks again for a while and stops only when no answer fits.
 */
export class UnfitRpcAnswerError extends FailureDispositionError {
  constructor(code: string, detail?: string) {
    super('reject', code, detail ? `${code}:${detail}` : code);
    this.name = 'UnfitRpcAnswerError';
  }
}

const MISSING_REVERT_DATA_PATTERN = /missing revert data|missing revert reason|no revert data/i;
const stripNullRevertField = (message: string): string => message.replace(/\brevert\s*=\s*null\b/gi, '');

/** Ethers wraps even throttling as CALL_EXCEPTION with "missing revert data".
 * Only a contract result or the node's original execution error proves a revert. */
export const isRpcExecutionFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const rpc = error as Error & {
    code?: unknown; data?: unknown; error?: { message?: unknown }; info?: { error?: { message?: unknown } };
  };
  const message = error instanceof RpcAnswerError ? error.message : rpc.info?.error?.message ?? rpc.error?.message;
  if (rpc.code === 'CALL_EXCEPTION' && typeof rpc.data === 'string' && rpc.data.startsWith('0x')) return true;
  return typeof message === 'string' && !MISSING_REVERT_DATA_PATTERN.test(message) &&
    /revert|out of gas|opcode|invalid jump|stack underflow|stack overflow/i.test(stripNullRevertField(message));
};

/** The chain that a node serves replaced a block. Fatal only when an Entity already certified that block. */
export const replacedBlockError = (finalizedCode: string | null, detail: string): Error =>
  finalizedCode ? new Error(`${finalizedCode}:${detail}`) : new RpcTransportUnavailableError(`J_RECEIPT_RANGE_REORG:${detail}`);

/** Missing hash-bound dispute bytes may become available on a later evidence read. */
export class DisputeEvidenceUnavailableError extends RpcTransportUnavailableError {
  constructor(
    readonly code:
      | 'J_DISPUTE_EVENT_START_BLOCK_MISSING'
      | 'J_DISPUTE_EVENT_PROOFBODY_LOG_MISSING'
      | 'J_DISPUTE_EVENT_STARTER_ARGUMENTS_MISSING'
      | 'J_DISPUTE_EVENT_REFERENCE_READ_FAILED',
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'DisputeEvidenceUnavailableError';
  }
}

export const isRpcTransportUnavailable = (error: unknown): boolean => {
  for (let current = error, depth = 0; current !== undefined && depth < 8; depth += 1) {
    if (current instanceof RpcTransportUnavailableError) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
};

const TRANSIENT_CODES = new Set([
  'NETWORK_ERROR',
  // A top-up cures it: the signed step waits and is sent again, it is never dropped.
  'INSUFFICIENT_FUNDS',
  'SERVER_ERROR',
  'TIMEOUT',
  'NONCE_EXPIRED',
  'REPLACEMENT_UNDERPRICED',
  'TRANSACTION_REPLACED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
]);

const TERMINAL_CODES = new Set([
  'CALL_EXCEPTION',
  'INVALID_ARGUMENT',
  'ACTION_REJECTED',
  'UNSUPPORTED_OPERATION',
]);

const errorRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;

const nestedErrorValues = (error: unknown): unknown[] => {
  const root = errorRecord(error);
  const info = errorRecord(root?.['info']);
  return [error, root?.['cause'], root?.['error'], info?.['error']].filter(value => value !== undefined);
};

const errorCode = (error: unknown): string => {
  for (const value of nestedErrorValues(error)) {
    const code = errorRecord(value)?.['code'];
    if (typeof code === 'string' || typeof code === 'number') {
      const normalized = String(code).trim().toUpperCase();
      if (normalized) return normalized;
    }
  }
  return '';
};

const jAdapterFailureMessage = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message;
  const message = errorRecord(error)?.['message'];
  return typeof message === 'string' && message ? message : String(error);
};

const failureSearchText = (error: unknown, message: string): string => {
  const messages = nestedErrorValues(error).flatMap(value => {
    if (value instanceof Error && value.message) return [value.message];
    const nestedMessage = errorRecord(value)?.['message'];
    return typeof nestedMessage === 'string' ? [nestedMessage] : [];
  });
  return [message, ...messages].join(' ');
};

const hasRevertedReceipt = (error: unknown): boolean =>
  nestedErrorValues(error).some(value => {
    const status = errorRecord(errorRecord(value)?.['receipt'])?.['status'];
    return status === 0 || status === 0n || status === '0x0' || status === '0x00' || status === '0';
  });

const hasExplicitRevertMessage = (message: string): boolean => {
  if (MISSING_REVERT_DATA_PATTERN.test(message)) return false;
  const cleaned = stripNullRevertField(message);
  return /staticCall revert|execution reverted|reverted with|VM Exception|\bpanic\b/i.test(cleaned);
};

const classifyCategory = (code: string, message: string, error: unknown): JAdapterFailureCategory => {
  // Ethers v6 wraps throttling / missing responses as CALL_EXCEPTION with
  // "missing revert data" or UNKNOWN_ERROR/BAD_DATA. Only a mined reverted
  // receipt, real contract revert payload, or explicit execution revert error
  // proves a terminal revert (W1-19 F2).
  if (code === 'CALL_EXCEPTION') {
    if (hasRevertedReceipt(error) || isRpcExecutionFailure(error) || hasExplicitRevertMessage(message)) {
      return 'terminal';
    }
    return 'transient';
  }
  if (TERMINAL_CODES.has(code)) return 'terminal';
  if (
    !MISSING_REVERT_DATA_PATTERN.test(message) &&
    /staticCall revert|execution reverted|\brevert(?:ed)?\b|panic\b/i.test(stripNullRevertField(message))
  ) {
    return 'terminal';
  }
  if (TRANSIENT_CODES.has(code)) return 'transient';
  if (code === 'UNKNOWN_ERROR' || (code === 'BAD_DATA' && /missing response for request/i.test(message))) {
    return 'transient';
  }
  // A gas estimate and a block gas limit are answers of one unauthenticated
  // RPC, which may lag or lie. Like a simulated revert, they never latch a
  // terminal failure: a node could otherwise block a counter-dispute for good.
  if (/J_GAS_(?:ESTIMATE_OVER_CAP|ESTIMATE_INVALID|LIMIT_OVER_CAP)|J_(?:CHAIN_)?BLOCK_GAS_LIMIT_INVALID/.test(message)) {
    return 'transient';
  }
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|Failed to fetch|NetworkError|Load failed/i.test(message) ||
    /transaction was not mined|timeout exceeded|request timeout|gateway timeout|\b503\b|\b504\b|rate limit/i.test(message) ||
    // BANDWITH_ERROR (TRON's spelling): the signer has too little TRX, which a top-up cures.
    /TRON_PREPARED_BROADCAST_FAILED:(?:SERVER_BUSY|CONNECTION_ERROR|BANDWITH_ERROR)|SERVER_BUSY/i.test(message) ||
    /nonce (?:has already been used|too (?:low|high)|expired)|replacement (?:fee too low|transaction underpriced)|replacement underpriced|already known|known transaction/i.test(message)
  ) {
    return 'transient';
  }
  return 'terminal';
};

export const classifyJAdapterFailure = (
  error: unknown,
  override: { message?: string; category?: JAdapterFailureCategory; code?: string } = {},
): JAdapterFailure => {
  const message = String(override.message ?? jAdapterFailureMessage(error));
  const extractedCode = errorCode(error);
  const category = override.category ?? (isRpcTransportUnavailable(error)
    ? 'transient'
    : classifyCategory(extractedCode, failureSearchText(error, message), error));
  const code = String(
    override.code || extractedCode || (category === 'transient' ? 'J_ADAPTER_TRANSIENT' : 'J_ADAPTER_TERMINAL'),
  )
    .trim()
    .toUpperCase();
  return { category, code, message };
};

export const makeJAdapterFailureResult = (
  error: unknown,
  override: { message?: string; category?: JAdapterFailureCategory; code?: string } = {},
): { success: false; error: string; failure: JAdapterFailure; txHash?: string } => {
  const failure = classifyJAdapterFailure(error, override);
  return {
    success: false,
    error: failure.message,
    failure,
    ...(error instanceof JBroadcastReceiptError ? { txHash: error.transactionHash } : {}),
  };
};
