import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getCreateAddress, isHexString, keccak256, toQuantity, type Wallet } from 'ethers';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import {
  BASE_FEE,
  BLOCK_PERIOD_SECONDS,
  CHAIN_ID,
  GAS_LIMIT,
  QBFT_MODULE_SHA256,
  RPC_PORTS,
  readGenesis,
  readLocalSigner,
  localRpc,
} from '../network';
import { fields, header, quantity, requireFact } from './catch-up-proof';

// Cancun computation profile only. No storage writes, external calls or value transfers.
// PUSH2 2581; loop: MSTORE(0, KECCAK256(0, 12000)); decrement; jump if nonzero; POP; STOP.
// Intrinsic 21000 + PUSH2 3 + memory 1399 + 2581 * (66 + 6 * 375) + POP 2 = 6000000.
const LOAD_CODE = '0x610a155b612ee05f205f5260019003806003575000';
const INIT_CODE = '0x60158060095f395ff3' + LOAD_CODE.slice(2);
const SETUP_NONCE = 8; // Seven CREATEs and bindShareDepository on a fresh local stack.
const SETUP_GAS = 100_000;
let stopping = false;

const rpc = (method: string, params: unknown[]) => localRpc(RPC_PORTS[0], method, params);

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
  requireFact(
    header(stack).hash === manifest['hash'] && quantity(stack['baseFeePerGas']) === BASE_FEE,
    'LOAD_STACK_MISMATCH',
  );
  for (const tag of ['latest', 'pending']) {
    const nonce = quantity(await rpc('eth_getTransactionCount', [genesis.deployer, tag]));
    requireFact(nonce === SETUP_NONCE, 'LOAD_FRESH_STACK_REQUIRED');
  }
  return genesis.deployer;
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

async function submit(wallet: Wallet, address: string, nonce: number) {
  const setup = nonce === SETUP_NONCE;
  const signed = await wallet.signTransaction({
    type: 0,
    chainId: CHAIN_ID,
    nonce,
    gasPrice: BASE_FEE * 2,
    value: 0,
    ...(setup ? { data: INIT_CODE, gasLimit: SETUP_GAS } : { to: address, gasLimit: GAS_LIMIT }),
  });
  const hash = keccak256(signed);
  requireFact((await rpc('eth_sendRawTransaction', [signed])) === hash, 'LOAD_WRONG_TX_HASH');
  const mined = await receipt(hash);
  const height = toQuantity(quantity(mined['blockNumber']));
  const block = fields(await rpc('eth_getBlockByNumber', [height, false]));
  const tip = header(block);
  const txs = block['transactions'];
  requireFact(
    block['number'] === height &&
      tip.hash === mined['blockHash'] &&
      quantity(block['baseFeePerGas']) === BASE_FEE &&
      Array.isArray(txs) &&
      txs.length === 1 &&
      txs[0] === hash &&
      quantity(mined['gasUsed']) === tip.gasUsed,
    'LOAD_BLOCK_MISMATCH',
  );
  if (setup) {
    requireFact(
      tip.gasUsed < SETUP_GAS &&
        isHexString(mined['contractAddress'], 20) &&
        mined['contractAddress'].toLowerCase() === address.toLowerCase() &&
        (await rpc('eth_getCode', [address, height])) === LOAD_CODE,
      'LOAD_CONTRACT_MISMATCH',
    );
  } else requireFact(tip.gasUsed === GAS_LIMIT, 'LOAD_INCOMPLETE_BLOCK');
  return { ...tip, parentHash: block['parentHash'], transactionHash: hash };
}

// One day plus an hour for warm-up, both observer runs and the height wait.
const MAX_LOAD_BLOCKS = (25 * 3600) / BLOCK_PERIOD_SECONDS;
export function loadCount(input: string | undefined) {
  requireFact(input && /^[1-9][0-9]{0,3}$/.test(input) && Number(input) <= MAX_LOAD_BLOCKS, 'LOAD_BLOCKS_OUT_OF_RANGE');
  return Number(input);
}

async function run(root: string, count: number) {
  const deployer = await verifyStack(root);
  const wallet = await readLocalSigner(root);
  requireFact(wallet.address === deployer, 'LOAD_WRONG_SIGNER');
  if (stopping) return;
  const address = getCreateAddress({ from: wallet.address, nonce: SETUP_NONCE });
  const log = await open(join(root, 'load.jsonl'), 'wx', 0o600);
  try {
    let previous = await submit(wallet, address, SETUP_NONCE);
    await log.writeFile(safeStringify({ setup: address, ...previous }) + '\n');
    let completed = 0;
    while (!stopping && completed < count) {
      const current = await submit(wallet, address, SETUP_NONCE + completed + 1);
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
  const [root, blocks] = Bun.argv.slice(2);
  if (!root || Bun.argv.length !== 4)
    throw new Error('Usage: bun --no-env-file tools/xlnc/sync/load.ts <dir> <blocks>');
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      stopping = true;
    });
  await run(resolve(root), loadCount(blocks));
}
