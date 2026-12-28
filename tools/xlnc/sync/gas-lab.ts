import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decodeRlp, getCreateAddress, toQuantity, type Wallet } from 'ethers';
import { STACK_ARTIFACTS } from '../../../core/jurisdiction/adapter/stack-manager/artifacts';
import { safeStringify } from '../../../core/protocol/serialization';
import { deployOnce, validatorProviders } from '../deploy';
import { agreedBlock } from '../deployment-evidence';
import { creationOrder, POST_DEPLOY_NONCE } from '../deployment-sequence';
import { localNodes } from './local-nodes';
import {
  CHAIN_ID,
  GAS_LIMIT,
  GAS_TARGET,
  MIN_PRIORITY_FEE,
  VALIDATOR_INDEXES,
  XLNC_SMOKE,
  initializeNetwork,
  nextBaseFee,
} from '../network';
import { requireFact } from './catch-up-proof';
import { loadCall } from './load';

// One disposable four-validator network with 1 s blocks. It answers four questions about the gas rules:
// does a deviating proposer get rejected, does the contract stack fit, does the base fee follow EIP-1559,
// and how fast does a stopped full node replay full blocks.
const besu = process.env['XLNC_BESU_BIN'];
const [rootArg, burstArg] = Bun.argv.slice(2);
if (!besu || !process.env['JAVA_HOME'] || !rootArg || !burstArg || !/^[1-9][0-9]{1,2}$/.test(burstArg))
  throw new Error('Usage: XLNC_BESU_BIN=... JAVA_HOME=... bun tools/xlnc/sync/gas-lab.ts <fresh-dir> <full-blocks 10..280>');
const root = resolve(rootArg);
const burst = Number(burstArg);
// From the 7 wei floor, 280 full blocks cost the deployer under a quarter of its genesis balance.
requireFact(burst <= 280, 'LAB_BURST_UNAFFORDABLE');
const DEVIATING_TARGET = 10_500_000;
// The burst pays far more than the 1 coin per transaction that the RPC accepts by default.
const LAB_ARGS = ['--rpc-tx-feecap=0'];
const LATE = 3; // validator 4: first the deviating proposer, later the node that replays the burst
const providers = validatorProviders();
const nodes = localNodes(root, besu, XLNC_SMOKE);
const rpc = providers[0];

type Block = { number: number; miner: string; gasLimit: number; gasUsed: number; baseFee: bigint; hash: string };
async function block(height: number): Promise<Block> {
  const raw = await rpc.send('eth_getBlockByNumber', [toQuantity(height), false]);
  requireFact(raw && Number(raw.number) === height, `LAB_BLOCK_${height}`);
  return {
    number: height,
    miner: String(raw.miner).toLowerCase(),
    gasLimit: Number(raw.gasLimit),
    gasUsed: Number(raw.gasUsed),
    baseFee: BigInt(raw.baseFeePerGas),
    hash: raw.hash,
  };
}
const waitHeight = (height: number, seconds: number) =>
  nodes.waitFor(async () => (await rpc.getBlockNumber()) >= height, `height-${height}`, seconds * 1000);

/** Every header keeps the constitutional limit and the EIP-1559 base fee derived from its parent. */
async function checkRules(from: number, to: number) {
  const blocks = [await block(from - 1)];
  for (let n = from; n <= to; n++) {
    const parent = blocks[blocks.length - 1];
    const next = await block(n);
    requireFact(parent && next.gasLimit === GAS_LIMIT, `LAB_GAS_LIMIT_${n}`);
    requireFact(next.baseFee === nextBaseFee(parent.baseFee, parent.gasUsed), `LAB_BASE_FEE_${n}`);
    blocks.push(next);
  }
  return blocks.slice(1);
}

async function rejectedProposer(validators: string[]) {
  // installValidator assigns validator N the Nth address in sorted order.
  const deviating = [...validators].sort()[LATE]?.toLowerCase();
  requireFact(deviating, 'LAB_VALIDATOR');
  await Promise.all(
    VALIDATOR_INDEXES.map(i =>
      nodes.start(i, i === LATE ? [...LAB_ARGS, `--target-gas-limit=${DEVIATING_TARGET}`] : LAB_ARGS),
    ),
  );
  await Promise.all(VALIDATOR_INDEXES.map(i => nodes.waitForRpc(i, 60_000)));
  // Three full proposer rotations: the deviating validator had its turn at least twice.
  await waitHeight(12, 90);
  const blocks = await checkRules(1, 12);
  const proposers = new Set(blocks.map(b => b.miner));
  requireFact(!proposers.has(deviating) && proposers.size === 3, 'LAB_DEVIATING_PROPOSER_ACCEPTED');
  const refusals = (await readFile(join(root, 'validator-1.log'), 'utf8'))
    .split('\n')
    .filter(line => /Invalid block header: gasLimit = \d+ is outside range 10000000 --> 10000000/.test(line));
  requireFact(refusals.length > 0, 'LAB_NO_REFUSAL_LOGGED');
  const proposed = /gasLimit = (\d+)/.exec(refusals[0] ?? '')?.[1];
  // The same validator with the constitutional target proposes again.
  await nodes.stop(LATE);
  await nodes.start(LATE, LAB_ARGS);
  await nodes.waitForRpc(LATE, 60_000);
  const from = await rpc.getBlockNumber();
  await nodes.waitFor(async () => (await block(await rpc.getBlockNumber())).miner === deviating, 'honest-again', 60_000);
  const accepted = await rpc.getBlockNumber();
  await checkRules(from, accepted);
  return { deviatingTarget: DEVIATING_TARGET, proposedGasLimit: Number(proposed), refusalsLogged: refusals.length,
    blocksWhileDeviating: blocks.length, proposersWhileDeviating: proposers.size, acceptedAgainAtBlock: accepted };
}

const deploymentUnits = [...creationOrder.map(name => STACK_ARTIFACTS[name].contractName), 'bindShareDepository call'];

async function fullBlocks(wallet: Wallet, count: number) {
  const signer = wallet.connect(rpc);
  const call = loadCall(GAS_LIMIT);
  const setupNonce = await rpc.getTransactionCount(wallet.address);
  const contract = getCreateAddress({ from: wallet.address, nonce: setupNonce });
  const fees = { type: 2, chainId: CHAIN_ID, maxPriorityFeePerGas: MIN_PRIORITY_FEE };
  const setup = await signer.sendTransaction({ ...fees, nonce: setupNonce, data: call.initCode, gasLimit: 100_000,
    maxFeePerGas: 4 * MIN_PRIORITY_FEE });
  requireFact((await setup.wait(1, 30_000))?.status === 1 && (await rpc.getCode(contract)) === call.code, 'LAB_LOAD_SETUP');
  // One exact 10,000,000 gas call per block. The base fee rises 1/8 per block, so the burst costs about
  // 9 * 1.125^count times the starting fee. Wait on the idle chain until a quarter of the balance pays for it.
  const balance = await rpc.getBalance(wallet.address);
  const burstCost = (fee: bigint) => {
    let total = 0n;
    for (let i = 0; i < count; i++) {
      fee = nextBaseFee(fee, GAS_LIMIT);
      total += (fee + BigInt(MIN_PRIORITY_FEE)) * BigInt(GAS_LIMIT);
    }
    return total;
  };
  await nodes.waitFor(
    async () => burstCost((await block(await rpc.getBlockNumber())).baseFee) <= balance / 4n,
    'affordable-base-fee',
    300_000,
  );
  const maxFeePerGas = balance / BigInt(GAS_LIMIT) / 2n;
  const start = (await rpc.getBlockNumber()) + 1;
  // The pool refuses nonces far ahead of the mined one, so keep a queue of at most 64 transactions.
  let sent = 0;
  await nodes.waitFor(
    async () => {
      const mined = (await rpc.getTransactionCount(wallet.address)) - setupNonce - 1;
      for (; sent < count && sent < mined + 64; sent++) {
        await rpc.send('eth_sendRawTransaction', [await wallet.signTransaction({ ...fees, nonce: setupNonce + 1 + sent,
          to: contract, data: call.data, gasLimit: GAS_LIMIT, maxFeePerGas })]);
      }
      return mined === count;
    },
    'burst',
    (count * 3 + 60) * 1000,
  );
  const end = await rpc.getBlockNumber();
  const full = (await checkRules(start, end)).filter(b => b.gasUsed === GAS_LIMIT);
  const first = full[0];
  const last = full[full.length - 1];
  requireFact(first && last && full.length === count && last.number - first.number === count - 1, 'LAB_BURST_NOT_CONSECUTIVE');
  requireFact(full.every((b, i) => i === 0 || b.baseFee > (full[i - 1]?.baseFee ?? b.baseFee)), 'LAB_FEE_DID_NOT_RISE');
  return { first, last };
}

// Wall time includes JVM start and peering. The import rate is measured between the first imported
// missed block and the last one, by polling the node's own head.
async function replay(missed: Block[]) {
  const from = missed[0]?.number;
  const to = missed[missed.length - 1]?.number;
  requireFact(from !== undefined && to !== undefined, 'LAB_NOTHING_TO_REPLAY');
  const gasThrough = (height: number) => missed.filter(b => b.number <= height).reduce((sum, b) => sum + b.gasUsed, 0);
  const started = performance.now();
  await nodes.start(LATE, LAB_ARGS);
  await nodes.waitForRpc(LATE, 60_000);
  const late = providers[LATE];
  let first: { ms: number; height: number } | undefined;
  await nodes.waitFor(
    async () => {
      const height = await late.getBlockNumber();
      if (!first && height >= from) first = { ms: performance.now(), height };
      return height >= to;
    },
    'replay',
    600_000,
  );
  const done = performance.now();
  await agreedBlock(providers, to);
  requireFact(first, 'LAB_REPLAY_NOT_OBSERVED');
  const gas = gasThrough(to);
  const importGas = gas - gasThrough(first.height);
  const importMs = Math.round(done - first.ms);
  const wallMs = Math.round(done - started);
  return { fromBlock: from, toBlock: to, gas, wallMs, wallMgasPerSecond: gas / 1e6 / (wallMs / 1000),
    importFromBlock: first.height + 1, importGas, importMs, importMgasPerSecond: importGas / 1e6 / (importMs / 1000) };
}

async function footprint() {
  const size = async (dir: string): Promise<number> => {
    let bytes = 0;
    for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }))
      if (entry.isFile()) bytes += (await stat(join(entry.parentPath, entry.name))).size;
    return bytes;
  };
  const pid = nodes.pid(0);
  const status = pid ? await readFile(`/proc/${pid}/status`, 'utf8') : '';
  const rssKib = Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1]);
  return { validatorDatabaseBytes: await size(join(root, 'validator-1/database')), validatorRssKib: rssKib,
    javaOptions: process.env['BESU_OPTS'] ?? null };
}

try {
  const { wallet, validators } = await initializeNetwork(root, besu, XLNC_SMOKE);
  const rejection = await rejectedProposer(validators);
  console.log(`XLNC_LAB:deviating-proposer-rejected:${safeStringify(rejection)}`);

  const deployment = await deployOnce(root, XLNC_SMOKE, providers, wallet);
  const stack = deployment.deploymentReceipts.map((r, i) => ({
    unit: deploymentUnits[i], gasUsed: Number(r.gasUsed), percentOfBlock: Math.round((Number(r.gasUsed) / GAS_LIMIT) * 1000) / 10,
  }));
  requireFact(stack.length === POST_DEPLOY_NONCE && stack.every(s => s.gasUsed <= GAS_LIMIT), 'LAB_STACK_DOES_NOT_FIT');
  console.log(`XLNC_LAB:stack-fits:${safeStringify(stack)}`);
  const afterDeploy = await checkRules(1, deployment.height);
  const rose = afterDeploy.some((b, i) => (afterDeploy[i - 1]?.gasUsed ?? 0) > GAS_TARGET && b.baseFee > (afterDeploy[i - 1]?.baseFee ?? b.baseFee));
  requireFact(rose, 'LAB_NO_RISE_AFTER_HEAVY_DEPLOY_BLOCK');

  await nodes.stop(LATE);
  const stoppedAt = await rpc.getBlockNumber();
  const { first, last } = await fullBlocks(wallet, burst);
  console.log(`XLNC_LAB:burst:${first.number}-${last.number}`);
  // Twenty quiet blocks: the fee must fall again.
  await waitHeight(last.number + 20, 90);
  const quiet = await checkRules(last.number + 1, last.number + 20);
  const idle = quiet.filter(b => b.gasUsed === 0);
  requireFact(idle.length >= 15 && (quiet[quiet.length - 1]?.baseFee ?? last.baseFee) < last.baseFee / 4n, 'LAB_FEE_DID_NOT_FALL');
  const baseFee = {
    beforeBurstWei: (await block(first.number - 1)).baseFee.toString(),
    firstFullBlockWei: first.baseFee.toString(),
    lastFullBlockWei: last.baseFee.toString(),
    after20QuietBlocksWei: quiet[quiet.length - 1]?.baseFee.toString(),
    everyHeaderMatchesEip1559: true,
  };
  console.log(`XLNC_LAB:base-fee:${safeStringify(baseFee)}`);

  const tip = await rpc.getBlockNumber();
  const missed = await checkRules(stoppedAt + 1, tip);
  const catchUp = await replay(missed);
  console.log(`XLNC_LAB:replay:${safeStringify(catchUp)}`);
  // A full block committed in round zero, for the header hashing test.
  let header;
  for (let n = last.number; n >= first.number && !header; n--) {
    const raw = await rpc.send('eth_getBlockByNumber', [toQuantity(n), false]);
    if (decodeRlp(raw.extraData)[3] === '0x') header = raw;
  }
  requireFact(header, 'LAB_NO_ROUND_ZERO_BLOCK');
  const evidence = { kind: 'xlnc-gas-rules-lab', chainId: CHAIN_ID, blockPeriodSeconds: 1, blockGasLimit: GAS_LIMIT,
    blockGasTarget: GAS_TARGET, minPriorityFeeWei: MIN_PRIORITY_FEE, qbftModuleSha256: deployment.qbftModuleSha256,
    rejection, stack, burst: { fullBlocks: burst, first: first.number, last: last.number }, baseFee, catchUp,
    footprint: await footprint(), fullBlockHeader: header };
  await Bun.write(join(root, 'gas-lab.json'), safeStringify(evidence, 2));
  console.log(`XLNC_GAS_LAB_OK:${join(root, 'gas-lab.json')}`);
} finally {
  try {
    await nodes.shutdown();
  } finally {
    providers.forEach(provider => provider.destroy());
  }
}
