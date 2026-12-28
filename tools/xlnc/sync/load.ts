import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getCreateAddress, isHexString, keccak256, toQuantity, type Wallet } from 'ethers';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { POST_DEPLOY_NONCE } from '../deployment-sequence';
import {
  BLOCK_PERIOD_SECONDS,
  CHAIN_ID,
  GAS_LIMIT,
  GAS_TARGET,
  MIN_PRIORITY_FEE,
  QBFT_MODULE_SHA256,
  nextBaseFee,
  RPC_PORTS,
  VALIDATOR_INDEXES,
  readGenesis,
  readLocalSigner,
  localRpc,
} from '../network';
import { fields, header, quantity, requireFact } from './catch-up-proof';

// Cancun computation profile only. No storage writes, external calls or value transfers.
// PUSH2 rounds; loop: MSTORE(0, KECCAK256(0, 12000)); decrement; jump if nonzero; POP; STOP.
// Gas = intrinsic 21000 + PUSH2 3 + memory 1399 + POP 2 + rounds * (66 + 6 * 375) + 4 per zero calldata byte.
const FIXED_GAS = 21000 + 3 + 1399 + 2;
const ROUND_GAS = 66 + 6 * 375;
/** A contract and calldata whose call uses exactly `gas`: 2149 rounds + 128 bytes for 5,000,000, 4308 + 67 for 10,000,000. */
export function loadCall(gas: number) {
  const rounds = Math.floor((gas - FIXED_GAS) / ROUND_GAS);
  const rest = gas - FIXED_GAS - rounds * ROUND_GAS;
  requireFact(rounds > 0 && rounds <= 0xffff && rest % 4 === 0, 'LOAD_GAS_NOT_EXACT');
  const code = '0x61' + rounds.toString(16).padStart(4, '0') + '5b612ee05f205f5260019003806003575000';
  return { code, initCode: '0x60158060095f395ff3' + code.slice(2), data: '0x' + '00'.repeat(rest / 4) };
}
const LOAD_PROFILES = { target: GAS_TARGET, limit: GAS_LIMIT } as const;
const SETUP_GAS = 100_000;
let stopping = false;

const VALIDATOR_RPC_PORTS: readonly number[] = VALIDATOR_INDEXES.map(index => RPC_PORTS[index]);
const TRANSIENT_RPC_ERROR_CODES = new Set(['ECONNREFUSED', 'ConnectionRefused', 'ECONNRESET', 'ETIMEDOUT']);
const RPC_MAX_RETRIES = 5;
const RPC_INITIAL_BACKOFF_MS = 500;
const RPC_MAX_BACKOFF_MS = 8_000;
let rpcCursor = 0;

/** Identify transient socket or timeout failures safe to retry on another validator RPC. */
export function isTransientRpcError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  if ('code' in error && typeof error.code === 'string' && TRANSIENT_RPC_ERROR_CODES.has(error.code)) return true;
  const cause = 'cause' in error ? error.cause : undefined;
  if (
    cause &&
    typeof cause === 'object' &&
    'code' in cause &&
    typeof cause.code === 'string' &&
    TRANSIENT_RPC_ERROR_CODES.has(cause.code)
  )
    return true;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT/i.test(error.message);
}

/**
 * Call a validator RPC with round-robin failover across configured ports and
 * bounded exponential backoff (500ms -> 8s, up to 5 retries) on transient errors.
 */
export async function rpcWithFailover(
  method: string,
  params: unknown[],
  options?: {
    ports?: readonly number[];
    call?: (port: number, method: string, params: unknown[]) => Promise<unknown>;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, port: number, error: unknown) => void;
    maxRetries?: number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
  },
): Promise<unknown> {
  const ports = options?.ports ?? VALIDATOR_RPC_PORTS;
  requireFact(ports.length > 0, 'LOAD_NO_RPC_PORTS');
  const call = options?.call ?? localRpc;
  const sleep = options?.sleep ?? (ms => Bun.sleep(ms));
  const maxRetries = options?.maxRetries ?? RPC_MAX_RETRIES;
  const initialBackoffMs = options?.initialBackoffMs ?? RPC_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options?.maxBackoffMs ?? RPC_MAX_BACKOFF_MS;
  let lastError: unknown;
  let cursor = options?.ports ? 0 : rpcCursor;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const port = ports[cursor % ports.length]!;
    try {
      return await call(port, method, params);
    } catch (error) {
      if (!isTransientRpcError(error) || attempt === maxRetries) throw error;
      lastError = error;
      options?.onRetry?.(attempt + 1, port, error);
      cursor = (cursor + 1) % ports.length;
      if (!options?.ports) rpcCursor = cursor;
      const delayMs = Math.min(maxBackoffMs, initialBackoffMs * 2 ** attempt);
      await sleep(delayMs);
    }
  }
  throw lastError;
}

const ALREADY_SUBMITTED_RPC_RE = /already known|known transaction|nonce too low/i;

/**
 * Broadcast a signed transaction and fall through to `waitForReceipt(hash)`
 * only after a retry or an already-known / nonce-too-low error. Accepts only
 * a receipt matching the exact `hash` with `status === 1`.
 */
export async function sendSignedTransaction(
  hash: string,
  send: (onRetry: () => void) => Promise<unknown>,
  waitForReceipt: (txHash: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  let retried = false;
  try {
    const sent = await send(() => {
      retried = true;
    });
    requireFact(sent === hash, 'LOAD_WRONG_TX_HASH');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!retried && !ALREADY_SUBMITTED_RPC_RE.test(message)) throw error;
    const mined = await waitForReceipt(hash);
    requireFact(mined['transactionHash'] === hash && quantity(mined['status']) === 1, 'LOAD_FAILED_TX');
    return mined;
  }
  return waitForReceipt(hash);
}

const rpc = (method: string, params: unknown[]) => rpcWithFailover(method, params);

export function loadContractAddress(deployer: string, latest: number, pending: number) {
  requireFact(latest === POST_DEPLOY_NONCE && pending === latest, 'LOAD_FRESH_STACK_REQUIRED');
  return getCreateAddress({ from: deployer, nonce: POST_DEPLOY_NONCE });
}

async function verifyStack(root: string) {
  const genesis = await readGenesis(root);
  const manifest = fields(safeParse(await Bun.file(join(root, 'deployment.json')).text()));
  requireFact(
    manifest['network'] === 'xlnc-local-devnet' &&
      manifest['chainId'] === CHAIN_ID &&
      manifest['qbftModuleSha256'] === QBFT_MODULE_SHA256 &&
      manifest['deployer'] === genesis.deployer &&
      manifest['blockGasLimit'] === GAS_LIMIT &&
      manifest['blockPeriodSeconds'] === BLOCK_PERIOD_SECONDS &&
      manifest['capitalAuthorized'] === 0,
    'LOAD_DEVNET_ONLY',
  );
  const chain = quantity(await rpc('eth_chainId', []));
  const block = fields(await rpc('eth_getBlockByNumber', ['0x0', false]));
  requireFact(
    chain === CHAIN_ID && header(block).hash === manifest['genesisHash'] && block['extraData'] === genesis.extraData,
    'LOAD_WRONG_GENESIS',
  );
  const height = manifest['height'];
  requireFact(typeof height === 'number' && Number.isSafeInteger(height) && height > 0, 'LOAD_INVALID_HEIGHT');
  const stack = fields(await rpc('eth_getBlockByNumber', [toQuantity(height), false]));
  requireFact(header(stack).hash === manifest['hash'], 'LOAD_STACK_MISMATCH');
  const latest = quantity(await rpc('eth_getTransactionCount', [genesis.deployer, 'latest']));
  const pending = quantity(await rpc('eth_getTransactionCount', [genesis.deployer, 'pending']));
  return { deployer: genesis.deployer, address: loadContractAddress(genesis.deployer, latest, pending) };
}

async function receipt(hash: string) {
  const deadline = performance.now() + 4 * BLOCK_PERIOD_SECONDS * 1000;
  while (performance.now() < deadline) {
    await Bun.sleep(1000);
    const raw = await rpc('eth_getTransactionReceipt', [hash]);
    if (raw === null) continue;
    const mined = fields(raw);
    requireFact(mined['transactionHash'] === hash && quantity(mined['status']) === 1, 'LOAD_FAILED_TX');
    return mined;
  }
  throw new Error(`XLNC_LOAD_RECEIPT_TIMEOUT:${hash}`);
}

const baseFee = (block: Record<string, unknown>) => {
  const raw = block['baseFeePerGas'];
  requireFact(isHexString(raw), 'LOAD_BASE_FEE');
  return BigInt(raw);
};

async function submit(wallet: Wallet, address: string, nonce: number, gas: number) {
  const setup = nonce === POST_DEPLOY_NONCE;
  const call = loadCall(gas);
  const tip = fields(await rpc('eth_getBlockByNumber', ['latest', false]));
  const signed = await wallet.signTransaction({
    type: 2,
    chainId: CHAIN_ID,
    nonce,
    // Twice the next base fee stays payable for five more full blocks.
    maxFeePerGas: 2n * nextBaseFee(baseFee(tip), header(tip).gasUsed) + BigInt(MIN_PRIORITY_FEE),
    maxPriorityFeePerGas: MIN_PRIORITY_FEE,
    value: 0,
    ...(setup ? { data: call.initCode, gasLimit: SETUP_GAS } : { to: address, data: call.data, gasLimit: gas }),
  });
  const hash = keccak256(signed);
  const mined = await sendSignedTransaction(
    hash,
    onRetry => rpcWithFailover('eth_sendRawTransaction', [signed], { onRetry }),
    receipt,
  );
  const number = quantity(mined['blockNumber']);
  const height = toQuantity(number);
  const block = fields(await rpc('eth_getBlockByNumber', [height, false]));
  const parent = fields(await rpc('eth_getBlockByNumber', [toQuantity(number - 1), false]));
  const head = header(block);
  const txs = block['transactions'];
  requireFact(
    block['number'] === height &&
      head.hash === mined['blockHash'] &&
      block['parentHash'] === header(parent).hash &&
      baseFee(block) === nextBaseFee(baseFee(parent), header(parent).gasUsed) &&
      Array.isArray(txs) &&
      txs.length === 1 &&
      txs[0] === hash &&
      quantity(mined['gasUsed']) === head.gasUsed,
    'LOAD_BLOCK_MISMATCH',
  );
  if (setup) {
    requireFact(
      head.gasUsed < SETUP_GAS &&
        isHexString(mined['contractAddress'], 20) &&
        mined['contractAddress'].toLowerCase() === address.toLowerCase() &&
        (await rpc('eth_getCode', [address, height])) === call.code,
      'LOAD_CONTRACT_MISMATCH',
    );
  } else requireFact(head.gasUsed === gas, 'LOAD_INCOMPLETE_BLOCK');
  return { ...head, baseFeePerGas: toQuantity(baseFee(block)), parentHash: block['parentHash'], transactionHash: hash };
}

// One day plus an hour for warm-up, both observer runs and the height wait.
const MAX_LOAD_BLOCKS = (25 * 3600) / BLOCK_PERIOD_SECONDS;
export function loadCount(input: string | undefined) {
  requireFact(input && /^[1-9][0-9]{0,3}$/.test(input) && Number(input) <= MAX_LOAD_BLOCKS, 'LOAD_BLOCKS_OUT_OF_RANGE');
  return Number(input);
}

async function run(root: string, count: number, gas: number) {
  const { deployer, address } = await verifyStack(root);
  const wallet = await readLocalSigner(root);
  requireFact(wallet.address === deployer, 'LOAD_WRONG_SIGNER');
  if (stopping) return;
  const log = await open(join(root, 'load.jsonl'), 'wx', 0o600);
  try {
    let previous = await submit(wallet, address, POST_DEPLOY_NONCE, gas);
    await log.writeFile(safeStringify({ setup: address, ...previous }) + '\n');
    let completed = 0;
    while (!stopping && completed < count) {
      const current = await submit(wallet, address, POST_DEPLOY_NONCE + completed + 1, gas);
      requireFact(current.number === previous.number + 1 && current.parentHash === previous.hash, 'LOAD_GAP');
      await log.writeFile(safeStringify(current) + '\n');
      previous = current;
      completed++;
      if (completed === 1) console.log(`XLNC_LOAD_READY:${current.number}`);
    }
    console.log(`XLNC_LOAD_${completed === count ? 'OK' : 'STOPPED'}:${completed}`);
  } finally {
    await log.close();
  }
}

if (import.meta.main) {
  const [root, blocks, profile] = Bun.argv.slice(2);
  if (!root || Bun.argv.length !== 5 || (profile !== 'target' && profile !== 'limit'))
    throw new Error('Usage: bun --no-env-file tools/xlnc/sync/load.ts <dir> <blocks> <target|limit>');
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      stopping = true;
    });
  await run(resolve(root), loadCount(blocks), LOAD_PROFILES[profile]);
}
