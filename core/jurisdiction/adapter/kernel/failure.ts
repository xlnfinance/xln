import type { JAdapterFailure, JAdapterFailureCategory } from '../../../types/jurisdiction-runtime';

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

/** The node answered this one call with a JSON-RPC error. Providers throttle this way under HTTP 200. */
export class RpcAnswerError extends RpcTransportUnavailableError {
  readonly rpcCode: number | undefined;
  readonly data: string | undefined;

  constructor(id: number, readonly method: string, reply: { code?: number; message?: string; data?: string }) {
    super(`J_RECEIPT_BATCH_CALL_FAILED:${id}:${method}:${reply.message || 'unknown'}`);
    this.rpcCode = reply.code;
    this.data = reply.data;
  }
}

/** Only an execution request can revert. An index may describe a reorg as
 * "block reverted", while a real eth_call failure may have no prose at all. */
export const isRpcExecutionFailure = (error: Error): boolean => {
  if (error instanceof RpcAnswerError) {
    return (error.method === 'eth_call' || error.method === 'eth_estimateGas') &&
      (error.rpcCode === 3 || isRevertData(error.data));
  }
  const rpc = error as Error & { code?: unknown; data?: unknown; info?: { error?: { code?: unknown; data?: unknown } } };
  if (rpc.code !== 'CALL_EXCEPTION') return false;
  const upstream = rpc.info?.error;
  return upstream?.code === 3 || isRevertData(rpc.data) || isRevertData(upstream?.data);
};

const isRevertData = (data: unknown): boolean => typeof data === 'string' && /^0x(?:[\da-fA-F]{2})*$/.test(data);

/** The chain that a node serves replaced a block. Fatal only when an Entity already certified that block. */
export const replacedBlockError = (finalizedCode: string | null, detail: string): Error =>
  finalizedCode ? new Error(`${finalizedCode}:${detail}`) : new RpcTransportUnavailableError(`J_RECEIPT_RANGE_REORG:${detail}`);

/** Missing hash-bound dispute bytes may become available on a later evidence read. */
export class DisputeEvidenceUnavailableError extends RpcTransportUnavailableError {
  constructor(
    readonly code: 'J_DISPUTE_EVENT_START_BLOCK_MISSING' | 'J_DISPUTE_EVENT_PROOFBODY_LOG_MISSING' | 'J_DISPUTE_EVENT_STARTER_ARGUMENTS_MISSING' | 'J_DISPUTE_EVENT_REFERENCE_READ_FAILED',
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = 'DisputeEvidenceUnavailableError';
  }
}

export const TRANSIENT_RPC_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

export const isRpcTransportUnavailable = (error: unknown): boolean => {
  for (let current = error, depth = 0; current !== undefined && depth < 8; depth += 1) {
    if (current instanceof RpcTransportUnavailableError) return !isRpcExecutionFailure(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
};

const TRANSIENT_CODES = new Set([
  'NETWORK_ERROR',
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
  'INSUFFICIENT_FUNDS',
  'UNSUPPORTED_OPERATION',
]);

const errorRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;

const nestedErrorValues = (error: unknown): unknown[] => {
  const root = errorRecord(error);
  const info = errorRecord(root?.['info']);
  return [error, root?.['cause'], root?.['error'], info?.['error']].filter((value) => value !== undefined);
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
  const messages = nestedErrorValues(error).flatMap((value) => {
    if (value instanceof Error && value.message) return [value.message];
    const nestedMessage = errorRecord(value)?.['message'];
    return typeof nestedMessage === 'string' ? [nestedMessage] : [];
  });
  return [message, ...messages].join(' ');
};

const classifyCategory = (code: string, message: string): JAdapterFailureCategory => {
  if (TERMINAL_CODES.has(code)) return 'terminal';
  // Revert evidence wins over transport-looking words in the same message.
  if (/staticCall revert|execution reverted|\brevert(?:ed)?\b|panic\b/i.test(message)) return 'terminal';
  if (TRANSIENT_CODES.has(code)) return 'transient';
  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|Failed to fetch|NetworkError|Load failed/i.test(message) ||
    /transaction was not mined|timeout exceeded|request timeout|gateway timeout|\b503\b|\b504\b|rate limit/i.test(message) ||
    /nonce (?:has already been used|too (?:low|high)|expired)|replacement (?:fee too low|transaction underpriced)|replacement underpriced|already known|known transaction/i.test(message)
  ) return 'transient';
  return 'terminal';
};

export const classifyJAdapterFailure = (
  error: unknown,
  override: { message?: string; category?: JAdapterFailureCategory; code?: string } = {},
): JAdapterFailure => {
  const message = String(override.message ?? jAdapterFailureMessage(error));
  const extractedCode = errorCode(error);
  const category = override.category ?? classifyCategory(extractedCode, failureSearchText(error, message));
  const code = String(
    override.code || extractedCode || (category === 'transient' ? 'J_ADAPTER_TRANSIENT' : 'J_ADAPTER_TERMINAL'),
  ).trim().toUpperCase();
  return { category, code, message };
};

export const makeJAdapterFailureResult = (
  error: unknown,
  override: { message?: string; category?: JAdapterFailureCategory; code?: string } = {},
): { success: false; error: string; failure: JAdapterFailure; txHash?: string } => {
  const failure = classifyJAdapterFailure(error, override);
  return { success: false, error: failure.message, failure,
    ...(error instanceof JBroadcastReceiptError ? { txHash: error.transactionHash } : {}),
  };
};
