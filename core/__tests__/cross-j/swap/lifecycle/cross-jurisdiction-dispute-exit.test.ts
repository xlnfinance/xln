import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readVerifiedGetProof } from '../../../../jurisdiction/adapter/rpc/state-anchor/rpc-state-proof';
import { safeStringify } from '../../../../protocol/serialization';
import { fundEvmSigner } from '../../../../../scripts/tron/exit/steps';
import { closeRevealChain, startRevealChain, type RevealChain } from '../../../fixtures/jurisdiction/reveal-chains';

const root = mkdtempSync(join(tmpdir(), 'xln-dispute-exit-'));
const chains: RevealChain[] = [];
afterAll(async () => {
  for (const chain of chains) await closeRevealChain(chain);
  rmSync(root, { recursive: true, force: true });
});

// The names are those of the parties in the story. The full TRON check runs the same file against a TRON node.
const NETWORKS = [['Private Ethereum', 31_337], ['Native TVM', 31_338]] as const;

/** The blocks of a public chain come by themselves, and its nodes prove the state of recent ones. */
const NODE_OPTIONS = ['--mixed-mining', '--block-time', '1', '--preserve-historical-states'];

/** The wallet checks its state at a sealed block against the header. A balance written into that block would stop it. */
test('the gas money of the story leaves the last sealed block provable', async () => {
  // This chain seals a block only for a transaction, so nothing moves the head between the two reads.
  const { provider } = chains[chains.push(await startRevealChain(31_337, root)) - 1]!;
  const signerId = `0x${'77'.repeat(20)}`;
  const block = await provider.send('eth_getBlockByNumber', ['latest', false]);
  await fundEvmSigner(provider, { signerId });
  const { account } = await readVerifiedGetProof(
    (method, params) => provider.send(method, params), block.stateRoot, signerId, [], Number(block.number));
  expect(account).toBeNull();
  expect(await provider.getBalance(signerId)).toBe(100n * 10n ** 18n);
}, 30_000);

/** A person sells across two networks, the hub reveals and disappears, and the wallet alone ends both disputes. */
test('a disputed swap is followed to its end on both chains, and each pays the same traded part', async () => {
  const pair = await Promise.all(NETWORKS.map(([, chainId]) => startRevealChain(chainId, root, NODE_OPTIONS)));
  chains.push(...pair);
  const jurisdictions = Object.fromEntries(NETWORKS.map(([name, chainId], index) => {
    const { adapter, rpcUrl } = pair[index]!;
    return [name, {
      name, mode: 'rpc', chainId, rpc: rpcUrl, blockTimeMs: 1_000, contracts: adapter.addresses,
      entityRegistryDeploymentBlock: adapter.entityRegistryDeploymentBlock, currency: 'ETH', explorer: '', status: 'active',
    }];
  }));
  const configuration = join(root, 'dual-jurisdictions.json');
  await Bun.write(configuration, safeStringify({
    version: '1.0', lastUpdated: new Date().toISOString(), defaults: { timeout: 30_000, retryAttempts: 3, gasLimit: 1_000_000 }, jurisdictions,
  }));
  await Bun.write(join(root, 'chain-clock'), new Uint8Array(8));
  const story = Bun.spawn([process.execPath, resolve(import.meta.dir, '../../../../../scripts/tron/exit/cross-exit.ts')], {
    env: { ...process.env, XLN_TRON_STAND_PATH: root, XLN_DB_PATH: join(root, 'cross-exit/runtime'), XLN_JURISDICTIONS_PATH: configuration },
    stdout: 'pipe', stderr: 'inherit',
  });
  const output = await new Response(story.stdout).text();
  if (await story.exited !== 0) throw new Error(output.slice(-8_000));
  expect(output).toContain('NATIVE_CROSS_EXIT_VERIFIED');
}, 180_000);
