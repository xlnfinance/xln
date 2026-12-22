import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import { getBytes, Wallet } from 'ethers';

import {
  planRevealPort, revealPortDeadline, revealRegistryOf, type RevealPortOrder,
} from '../../../core/extensions/cross-j/reveal-port';
import { createJAdapter, createXlnJsonRpcProvider } from '../../../core/jurisdiction/adapter';
import { getJurisdictionStackId } from '../../../core/jurisdiction/machine/jurisdiction-stack';
import { offerRevealPorts } from '../../../core/node/watchtower/client';
import { startStandaloneWatchtowerServer } from '../../../core/node/watchtower/standalone-server';
import { buildHashLadderProof, revealHashLadder } from '../../../core/protocol/htlc/hash-ladder';
import { ladderHashForPull, revealWitness } from '../../../core/protocol/htlc/registry-slot';
import { safeStringify } from '../../../core/protocol/serialization';
import { deriveDrillParties } from './watchtower-appointment';
import { loadVerifiedStand, STAND_KEY } from './watchtower-stand-guard';

// Two swaps between the private Ethereum and the real local java-tron, one each way. Each hub reveals on its Source
// chain and nobody reveals on the Target chain, so the production tower alone must do it: it reads both event logs and
// signs for both networks. `--watchtower` runs first on the same stand and funds this tower on TRON.
const SECONDS_TO_CLOSE = 40;
const ETHEREUM_RPC = 'http://127.0.0.1:18546';
const data = resolve(process.env['XLN_TRON_STAND_PATH'] ?? '');
const configurationPath = `${data}/dual-jurisdictions.json`;
assert.equal(process.env['XLN_JURISDICTIONS_PATH'], configurationPath);

const native = await loadVerifiedStand(data);
const { ethereum } = (await Bun.file(configurationPath).json()).jurisdictions;
assert.equal(ethereum.rpc, ETHEREUM_RPC);
assert.equal(ethereum.chainId, 31_337);
const { towerKey, revealWalletAddress } = deriveDrillParties();
process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS'] = String(native.chainId);
process.env['XLN_WATCHTOWER_TRON_FULL_HOST'] = native.fullHost;
process.env['XLN_WATCHTOWER_TRON_SOLIDITY_HOST'] = native.solidityHost;

const waitFor = async (label: string, timeoutMs: number, done: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!await done()) {
    if (Date.now() >= deadline) throw new Error(`NATIVE_REVEAL_PORT_TIMEOUT:${label}`);
    await Bun.sleep(500);
  }
};

const startTower = () => startStandaloneWatchtowerServer({
  host: '127.0.0.1', port: 0, towerId: 'native-reveal-port', dbPath: `${data}/reveal-port.level`,
  towerPrivateKey: towerKey, enableLastResortAgent: true, sweepIntervalMs: 1_000, allowedRpcUrls: [native.rpc, ETHEREUM_RPC],
});

const openChain = async (config: Parameters<typeof createJAdapter>[0], payerKey: string) => {
  const adapter = await createJAdapter(config);
  const provider = createXlnJsonRpcProvider(config.rpcUrl!, adapter.chainId);
  const readBlock = (block: string): Promise<{ number: string; transactions: { from: string; hash: string }[] }> =>
    provider.send('eth_getBlockByNumber', [block, true]);
  const firstBlock = Number((await readBlock('latest')).number) + 1;
  /** Native TRON keeps no account nonce, so what the tower paid for is counted in the blocks themselves. */
  const towerTransactions = async (): Promise<string[]> => {
    const count = Number((await readBlock('latest')).number) - firstBlock + 1;
    const blocks = await Promise.all(Array.from({ length: count }, (_, index) => readBlock(`0x${(firstBlock + index).toString(16)}`)));
    return blocks.flatMap(block => block.transactions).filter(({ from }) => from.toLowerCase() === revealWalletAddress).map(({ hash }) => hash);
  };
  const stackId = getJurisdictionStackId({ chainId: adapter.chainId, depositoryAddress: adapter.addresses.depository });
  return { adapter, provider, stackId, payerKey: getBytes(payerKey), towerTransactions, close: async () => { provider.destroy(); await adapter.close(); } };
};
type Chain = Awaited<ReturnType<typeof openChain>>;

const openSwap = (source: Chain, target: Chain, fillRatio: number) => {
  const ladder = buildHashLadderProof(`native-reveal-port:${source.stackId}`);
  const order: RevealPortOrder = {
    fullHash: ladder.fullHash, partialRoot: ladder.partialRoot,
    sourceDeadline: Math.floor(Date.now() / 1_000) + SECONDS_TO_CLOSE, source: source.stackId, target: target.stackId,
  };
  const { fullHash, partialRoot, sourceDeadline } = order;
  return {
    order, target, fillRatio,
    /** Written with the call that a Runtime makes on the Target chain while its user is online. */
    revealOnSource: () => source.adapter.registerHashLadderReveal(source.payerKey, {
      fullHash, partialRoot, deadline: sourceDeadline, witness: revealWitness(revealHashLadder(ladder, fillRatio)),
    }),
    /** What such a Runtime would carry now, read through its own adapters. */
    plannedByRuntime: async (): Promise<number | undefined> => {
      const open = async (stackId: string) => revealRegistryOf((stackId === order.source ? source : target).adapter);
      return (await planRevealPort(order, open, Math.floor(Date.now() / 1_000)))?.witness.fillRatio;
    },
    targetRatio: async (): Promise<number> => Number(
      await target.adapter.depository.hashLadderReveals(ladderHashForPull(order), revealPortDeadline(order)),
    ),
  };
};

const tron = await openChain({
  mode: 'tron', chainId: native.chainId, rpcUrl: native.rpc, tronFullHost: native.fullHost, tronSolidityHost: native.solidityHost,
  privateKey: STAND_KEY,
  fromReplica: { contracts: native.contracts, entityRegistryDeploymentBlock: native.entityRegistryDeploymentBlock },
}, `0x${STAND_KEY}`);
const evmPayer = Wallet.createRandom();
const evm = await openChain({
  mode: 'rpc', chainId: ethereum.chainId, rpcUrl: ETHEREUM_RPC,
  fromReplica: { contracts: ethereum.contracts, entityRegistryDeploymentBlock: ethereum.entityRegistryDeploymentBlock },
}, evmPayer.privateKey);
let tower = startTower();
try {
  assert(await tron.provider.getBalance(revealWalletAddress) > 0n, 'NATIVE_REVEAL_PORT_NEEDS_WATCHTOWER_PHASE');
  for (const address of [revealWalletAddress, evmPayer.address]) {
    await evm.provider.send('anvil_setBalance', [address, `0x${(10n ** 18n).toString(16)}`]);
  }
  // A full fill travels as one secret and a partial one as four, so the two directions cover both.
  const swaps = [openSwap(tron, evm, 0xffff), openSwap(evm, tron, 0x8421)];
  const orders = new Map(swaps.map(({ order }) => [order.source, order]));
  assert.deepEqual(await offerRevealPorts(orders, [`http://127.0.0.1:${tower.server.port}`]), new Set(orders.keys()));
  await Promise.all(swaps.map(swap => swap.revealOnSource()));
  assert.deepEqual(await Promise.all(swaps.map(swap => swap.targetRatio())), [0, 0]);
  await tower.close();
  assert.deepEqual(await Promise.all(swaps.map(swap => swap.plannedByRuntime())), swaps.map(swap => swap.fillRatio));
  tower = startTower();
  await Promise.all(swaps.map(({ order, targetRatio, fillRatio }) =>
    waitFor(`ported:${order.target}`, 120_000, async () => await targetRatio() === fillRatio)));
  await Bun.sleep(10_000); // Ten more sweeps find nothing left to pay for.
  const ported = await Promise.all(swaps.map(async ({ order, target, fillRatio }) => {
    const transactions = await target.towerTransactions();
    assert.equal(transactions.length, 1, `NATIVE_REVEAL_PORT_PAID:${order.target}:${transactions.length}`);
    return { ...order, fillRatio, transaction: transactions[0] };
  }));
  await Bun.write(`${data}/reveal-port.json`, safeStringify({ stage: 'reveals-ported', payer: revealWalletAddress, ported }, 2));
  console.log('NATIVE_REVEAL_PORT_VERIFIED', safeStringify(ported));
} finally {
  await tower.close();
  await Promise.all([tron.close(), evm.close()]);
}
