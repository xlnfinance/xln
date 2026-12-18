import {
  JBroadcastReceiptError,
  RpcTransportUnavailableError,
  TRANSIENT_RPC_HTTP_STATUSES,
} from '../../../protocol/errors/j-adapter-failure';
import type { Signer } from 'ethers';
import { ethers } from 'ethers';
import { normalizeReceiptHash, parseReceiptQuantity } from '../../machine/receipt-codec';
import { applyJBlockHeadersIngressTransform } from '../watcher';
import type { RpcBatchCall } from '../receipt-root';
import {
  decodeRpcReceipt,
  asRpcTxResponse,
  type FeeOverrides,
  type RpcReceipt,
} from './rpc-boundary';
import {
  sendBatchInChunks,
  sendRpcBatch,
  type RpcBatchRequest,
  type RpcBatchSend,
  type RpcBatchResponse,
} from '../rpc-utils';
import { GAS_HEADROOM_BPS, applyGasHeadroom, gasLimitWithinCap, transactionGasCap } from '../chain-ids';
import type { JAdapterConfig } from '../types';
import { resolveRpcFinalityDepth } from './rpc-finality';
import { assertTronRpcHeaderBinding, parseNativeTronHeader } from '../operations/tron-authority';

export type RpcChainIo = {
  maxFeePerGasWei: bigint;
  buildFeeOverrides(): Promise<FeeOverrides>;
  waitForReceipt(txLike: unknown, label: string): Promise<RpcReceipt>;
  signerForPrivateKey(privateKey: string): Promise<Signer>;
  /**
   * The gas limit to send with: the estimate plus headroom, at least `floor`,
   * within the chain's transaction cap. Throws J_GAS_ESTIMATE_OVER_CAP when
   * the estimate itself does not fit (gasLimitWithinCap).
   */
  estimateGas(estimate: () => Promise<bigint>, floor?: bigint): Promise<bigint>;
  readCurrentBlockNumber(): Promise<number>;
  readLatestBlockTimestamp(): Promise<number>;
  readSafeBlockNumber(): Promise<number>;
  readBlockHeaders(heights: number[]): Promise<Array<{ jHeight: number; jBlockHash: string }>>;
  sendAuthenticatedBatch(calls: readonly RpcBatchCall[]): Promise<unknown[]>;
  resolveFinalityDepth(scenarioMode: boolean): number;
};

type ChainIoSettings = {
  gasHeadroomBps: number;
  maxFeePerGasWei: bigint;
  txWaitConfirms: number;
  txWaitTimeoutMs: number;
};

const readSettings = (config: JAdapterConfig): ChainIoSettings => ({
  gasHeadroomBps: Math.max(10_000, Math.floor(Number(process.env['JADAPTER_GAS_HEADROOM_BPS'] ?? GAS_HEADROOM_BPS))),
  maxFeePerGasWei: ethers.parseUnits(
    String(Math.max(1, Math.floor(Number(process.env['JADAPTER_MAX_FEE_GWEI'] ?? '200')))),
    'gwei',
  ),
  txWaitConfirms: Math.max(
    1,
    Math.floor(Number(process.env['JADAPTER_TX_WAIT_CONFIRMS'] ?? config.txWaitConfirms ?? 1)),
  ),
  txWaitTimeoutMs: Math.max(
    10_000,
    Math.floor(Number(process.env['JADAPTER_TX_WAIT_TIMEOUT_MS'] ?? config.txWaitTimeoutMs ?? 300_000)),
  ),
});

const createFeeReader = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  maximum: bigint,
): RpcChainIo['buildFeeOverrides'] => async () => {
  if (config.mode === 'tron') return {};
  const feeData = await provider.getFeeData();
  // EIP-1559 permits a zero priority fee; only absent fields mean unsupported.
  if (feeData.maxFeePerGas === null || feeData.maxPriorityFeePerGas === null) {
    throw new Error(
      `[JAdapter:rpc] EIP-1559 fee data unavailable for chainId=${config.chainId}. Refusing gasPrice-only mode.`,
    );
  }
  return {
    maxFeePerGas: feeData.maxFeePerGas > maximum ? maximum : feeData.maxFeePerGas,
    maxPriorityFeePerGas: feeData.maxPriorityFeePerGas > maximum ? maximum : feeData.maxPriorityFeePerGas,
  };
};

const createReceiptWaiter = (settings: ChainIoSettings): RpcChainIo['waitForReceipt'] =>
  async (txLike, label) => {
    const tx = asRpcTxResponse(txLike);
    try {
      const receipt = await tx.wait(settings.txWaitConfirms, settings.txWaitTimeoutMs);
      if (!receipt) throw new Error(`${label} transaction was not mined (hash=${tx.hash})`);
      return decodeRpcReceipt(receipt);
    } catch (error) {
      throw new JBroadcastReceiptError(tx.hash, error);
    }
  };

const createSignerFactory = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
): RpcChainIo['signerForPrivateKey'] => async privateKey => {
  const forkable = signer as Signer & { forPrivateKey?: (key: string) => Signer };
  if (config.mode !== 'tron') return new ethers.Wallet(privateKey, provider);
  if (forkable.forPrivateKey) return forkable.forPrivateKey(privateKey);
  const { createTronSigner } = await import('../operations/tron-signer');
  return createTronSigner({
    provider,
    privateKey,
    rpcUrl: String(config.rpcUrl || ''),
    fullHost: config.tronFullHost,
    solidityHost: config.tronSolidityHost,
    apiKey: config.tronApiKey || process.env['TRONGRID_API_KEY'],
  });
};

const parseBlockNumber = (raw: unknown): number => {
  let blockNumber: number;
  try {
    blockNumber = Number(BigInt(String(raw)));
  } catch {
    throw new Error(`J_WATCHER_BLOCK_NUMBER_INVALID:${String(raw)}`);
  }
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error(`J_WATCHER_BLOCK_NUMBER_INVALID:${String(raw)}`);
  }
  return blockNumber;
};

export const parseBlockTimestamp = (raw: unknown): number => {
  let timestamp: number;
  try {
    timestamp = Number(BigInt(String(raw)));
  } catch {
    throw new Error(`J_CHAIN_BLOCK_TIMESTAMP_INVALID:${String(raw)}`);
  }
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error(`J_CHAIN_BLOCK_TIMESTAMP_INVALID:${String(raw)}`);
  }
  return timestamp;
};

const TRON_FETCH_TIMEOUT_MS = 10_000;

/**
 * One bounded TRON HTTP round trip. Timeouts, connection failures and HTTP
 * 429/5xx are typed transport outages: the watcher retries them, where an
 * unrecognised message used to exit the process.
 */
const fetchTronJson = async (
  config: JAdapterConfig,
  url: string,
  request: Readonly<{ body: string; label: string; detail?: string }>,
): Promise<unknown> => {
  const { body, label, detail = '' } = request;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TRON_FETCH_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(config.tronApiKey ? { 'TRON-PRO-API-KEY': config.tronApiKey } : {}),
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      throw new RpcTransportUnavailableError(`${label}_${timedOut ? 'TIMEOUT' : 'UNREACHABLE'}${detail}`, { cause: error });
    }
    if (!response.ok) {
      const message = `${label}_HTTP${detail}:${response.status}`;
      if (TRANSIENT_RPC_HTTP_STATUSES.has(response.status)) throw new RpcTransportUnavailableError(message);
      throw new Error(message);
    }
    try {
      return await response.json();
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      if (timedOut) throw new RpcTransportUnavailableError(`${label}_TIMEOUT${detail}`, { cause: error });
      throw new Error(`${label}_RESPONSE_INVALID${detail}`, { cause: error });
    }
  } finally {
    clearTimeout(timeout);
  }
};

const readTronSolidifiedBlockNumber = async (config: JAdapterConfig, provider: ethers.JsonRpcProvider): Promise<number> => {
  const fullHost = String(config.tronSolidityHost || config.tronFullHost || config.rpcUrl || '')
    .replace(/\/jsonrpc\/?$/i, '')
    .replace(/\/$/, '');
  if (!fullHost) throw new Error('TRON_FULL_HOST_MISSING');
  const rawPayload = await fetchTronJson(config, `${fullHost}/walletsolidity/getnowblock`, {
    body: '{}',
    label: 'TRON_SOLIDIFIED_HEAD',
  });
  // Reuse the canonical native-header parser + RPC binding so height, blockID
  // prefix, hash, and timestamp are all checked through one single boundary.
  const header = parseNativeTronHeader(rawPayload);
  const rpcBlock: unknown = await provider.send('eth_getBlockByNumber', [ethers.toQuantity(header.blockNumber), false]);
  assertTronRpcHeaderBinding(header, rpcBlock);
  return header.blockNumber;
};

const sendTronRpcCall = async (
  config: JAdapterConfig,
  request: RpcBatchRequest,
): Promise<RpcBatchResponse> => {
  const rpcUrl = String(config.rpcUrl || '').trim();
  if (!rpcUrl) throw new Error('TRON_RPC_URL_MISSING');
  const payload = await fetchTronJson(config, rpcUrl, {
    body: JSON.stringify(request),
    label: 'TRON_RPC',
    detail: `:${request.method}`,
  });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`TRON_RPC_RESPONSE_INVALID:${request.method}`);
  }
  const record = payload as Record<string, unknown>;
  const id = record['id'];
  if (id !== undefined && (!Number.isSafeInteger(id) || Number(id) < 0)) {
    throw new Error(`TRON_RPC_RESPONSE_INVALID:${request.method}`);
  }
  const error = record['error'];
  if (error !== undefined && (!error || typeof error !== 'object' || Array.isArray(error))) {
    throw new Error(`TRON_RPC_RESPONSE_INVALID:${request.method}`);
  }
  const errorRecord = error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown>
    : undefined;
  const errorMessage = typeof errorRecord?.['message'] === 'string' ? errorRecord['message'] : undefined;
  const typedPayload: RpcBatchResponse = {
    ...(id === undefined ? {} : { id: Number(id) }),
    ...(Object.hasOwn(record, 'result') ? { result: record['result'] } : {}),
    ...(error === undefined ? {} : errorMessage === undefined ? { error: {} } : { error: { message: errorMessage } }),
  };
  if (typedPayload.id !== request.id) {
    throw new Error(`TRON_RPC_ID_MISMATCH:${request.method}:${request.id}:${String(typedPayload.id)}`);
  }
  return typedPayload;
};

const sendTronRpcCalls = async (
  config: JAdapterConfig,
  requests: readonly RpcBatchRequest[],
): Promise<Map<number, RpcBatchResponse>> => {
  const responses = new Map<number, RpcBatchResponse>();
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < requests.length) {
      const request = requests[nextIndex++];
      if (!request) return;
      responses.set(request.id, await sendTronRpcCall(config, request));
    }
  };
  await Promise.all(Array.from({ length: Math.min(12, requests.length) }, worker));
  return responses;
};

const sendCalls = async (
  config: JAdapterConfig,
  requests: readonly RpcBatchRequest[],
): Promise<Map<number, RpcBatchResponse>> => {
  if (config.mode === 'tron') return sendTronRpcCalls(config, requests);
  const rpcUrl = String(config.rpcUrl || '').trim();
  if (!rpcUrl) throw new Error('J_RECEIPT_BATCH_RPC_URL_MISSING');
  return sendRpcBatch(rpcUrl, [...requests]);
};

const createAuthenticatedBatchSender = (
  config: JAdapterConfig,
): RpcChainIo['sendAuthenticatedBatch'] => async calls => {
  if (calls.length === 0) return [];
  const batch: RpcBatchRequest[] = calls.map((call, index) => ({
    id: index + 1,
    jsonrpc: '2.0',
    method: call.method,
    params: call.params,
  }));
  const responses = await sendCalls(config, batch);
  return batch.map(request => {
    const response = responses.get(request.id);
    if (!response) throw new Error(`J_RECEIPT_BATCH_RESPONSE_MISSING:${request.id}:${request.method}`);
    if (response.error) {
      throw new Error(
        `J_RECEIPT_BATCH_CALL_FAILED:${request.id}:${request.method}:${String(response.error.message || 'unknown')}`,
      );
    }
    if (!Object.prototype.hasOwnProperty.call(response, 'result')) {
      throw new Error(`J_RECEIPT_BATCH_RESULT_MISSING:${request.id}:${request.method}`);
    }
    return response.result;
  });
};

const createHeaderReader = (
  config: JAdapterConfig,
): RpcChainIo['readBlockHeaders'] => async heights => {
  const canonicalHeights = [...new Set(heights)].sort((left, right) => left - right);
  // The audit batch grows with authority evidence; above MAX_RPC_BATCH_CALLS
  // the proxy answers 413, which is fatal, so split it like every range read.
  const sendChunk: RpcBatchSend = async calls => {
    // Request id = height, unique within the deduplicated set.
    const requests: RpcBatchRequest[] = calls.map(call => ({ id: Number(call.params[0]), jsonrpc: '2.0', ...call }));
    const responses = await sendCalls(config, requests);
    return requests.map(({ id }) => responses.get(id));
  };
  const responses = await sendBatchInChunks(sendChunk, canonicalHeights.map(jHeight => ({
    method: 'eth_getBlockByNumber',
    params: [ethers.toQuantity(jHeight), false],
  })), config.mode === 'tron' ? 1 : 4) as Array<RpcBatchResponse | undefined>;
  const headers = canonicalHeights.map((id, index) => {
    const response = responses[index];
    const block = response?.result && typeof response.result === 'object'
      ? response.result as { hash?: unknown; number?: unknown; parentHash?: unknown }
      : null;
    if (response?.error || !block) {
      throw new Error(`J_HISTORY_HEADER_MISSING:height=${id} error=${String(response?.error?.message || 'none')}`);
    }
    const number = Number(parseReceiptQuantity(block.number, 'HEADER_BLOCK_NUMBER'));
    if (number !== id) throw new Error(`J_HISTORY_HEADER_NUMBER_MISMATCH:expected=${id}:actual=${number}`);
    return {
      jHeight: number,
      jBlockHash: normalizeReceiptHash(block.hash, 'HEADER_BLOCK_HASH'),
      parentHash: normalizeReceiptHash(block.parentHash, 'HEADER_PARENT_HASH'),
    };
  });
  for (let index = 1; index < headers.length; index += 1) {
    const parent = headers[index - 1];
    const child = headers[index];
    if (!parent || !child) continue;
    if (child.jHeight === parent.jHeight + 1 && child.parentHash !== parent.jBlockHash) {
      throw new Error(
        `J_HISTORY_HEADER_PARENT_MISMATCH:height=${child.jHeight}:expected=${parent.jBlockHash}:actual=${child.parentHash}`,
      );
    }
  }
  return applyJBlockHeadersIngressTransform(headers.map(({ jHeight, jBlockHash }) => ({ jHeight, jBlockHash })));
};

export const createRpcChainIo = (
  config: JAdapterConfig,
  provider: ethers.JsonRpcProvider,
  signer: Signer,
): RpcChainIo => {
  const settings = readSettings(config);
  const readLatestBlock = async (): Promise<Record<string, unknown>> => {
    const raw = await provider.send('eth_getBlockByNumber', ['latest', false]);
    if (typeof raw !== 'object' || raw === null) throw new Error('J_CHAIN_LATEST_BLOCK_INVALID');
    return raw as Record<string, unknown>;
  };
  const readLatestBlockTimestamp = async (): Promise<number> =>
    parseBlockTimestamp((await readLatestBlock())['timestamp']);
  const readBlockGasLimit = async (): Promise<bigint> => {
    const raw = (await readLatestBlock())['gasLimit'];
    if (typeof raw !== 'string' || !/^0x[0-9a-f]+$/i.test(raw)) {
      throw new Error(`J_CHAIN_BLOCK_GAS_LIMIT_INVALID:${String(raw)}`);
    }
    return BigInt(raw);
  };
  // config.chainId keys the cap table. createRpcAdapter refuses to build an
  // adapter unless eth_chainId of this provider equals it (readAndAssertRpcChainId),
  // and the block gas limit is read from the same provider at every estimate.
  const estimateGas = async (estimate: () => Promise<bigint>, floor = 0n): Promise<bigint> => {
    const estimated = await estimate();
    if (config.mode === 'tron') {
      const padded = applyGasHeadroom(estimated, settings.gasHeadroomBps);
      return padded < floor ? floor : padded;
    }
    return gasLimitWithinCap({
      estimate: estimated,
      cap: transactionGasCap(config.chainId, await readBlockGasLimit()),
      headroomBps: settings.gasHeadroomBps,
      floor,
    });
  };
  const readCurrentBlockNumber = async (): Promise<number> =>
    parseBlockNumber(await provider.send('eth_blockNumber', []));
  return {
    maxFeePerGasWei: settings.maxFeePerGasWei,
    buildFeeOverrides: createFeeReader(config, provider, settings.maxFeePerGasWei),
    waitForReceipt: createReceiptWaiter(settings),
    signerForPrivateKey: createSignerFactory(config, provider, signer),
    estimateGas,
    readCurrentBlockNumber,
    readLatestBlockTimestamp,
    readSafeBlockNumber: () =>
      config.mode === 'tron' ? readTronSolidifiedBlockNumber(config, provider) : readCurrentBlockNumber(),
    readBlockHeaders: createHeaderReader(config),
    sendAuthenticatedBatch: createAuthenticatedBatchSender(config),
    resolveFinalityDepth: scenarioMode => resolveRpcFinalityDepth(config, scenarioMode),
  };
};
