import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { sendPayment } from '../../../../../cli/lib/actions/pay';
import type { CliSession } from '../../../../../cli/lib/session';
import { deriveSignerAddressSync, getSignerPrivateKey } from '../../../../account/crypto';
import { generateLazyEntityId } from '../../../../entity/factory';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../../jurisdiction/adapter';
import {
  drainJWatcherBacklog,
  readChainBeforePaying,
} from '../../../../jurisdiction/adapter/operations/backlog-drain';
import { createTestEntityImportRuntimeTx } from '../../../../qa/entity-creation-fixture';
import {
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
  startRuntimeLoop,
  stopRuntimeLoopAndWait,
} from '../../../../runtime';
import { attachLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import { createJReplica, createJurisdictionConfig } from '../../../../scenarios/harness/boot';
import { commitRuntimeInput, ensureSignerKeysFromSeed, setScenarioStorageEnabled } from '../../../../scenarios/harness/helpers';
import { reservePort } from '../../../helpers/process/free-port';
import { cleanupTestProcesses, spawnTestProcess } from '../../../helpers/process/test-process';

const CHAIN_ID = 31_337;
const SEED = 'j-watcher-before-payment';
const NETWORK = 'Sleeper';
const clock = Date.now;
let adapter: JAdapter | null = null;
let folder: string | null = null;

afterEach(async () => {
  Date.now = clock;
  await adapter?.close();
  adapter = null;
  await cleanupTestProcesses();
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  folder = null;
});

test('a wallet that slept reads the chain before it pays, next to its running loop', async () => {
  const port = await reservePort();
  folder = await mkdtemp(join(tmpdir(), 'xln-before-payment-'));
  const args = ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(CHAIN_ID)];
  const anvil = spawnTestProcess('anvil', [...args, '--block-gas-limit', '60000000', '--silent', '--cache-path', folder], {
    env: { ...process.env, TMPDIR: folder },
  });
  anvil.stdout.resume();
  anvil.stderr.resume();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const probe = createXlnJsonRpcProvider(rpcUrl);
  for (let i = 0; !(await probe.getNetwork().catch(() => null)); i++) {
    if (i > 100) throw new Error('ANVIL_NOT_READY');
    await Bun.sleep(50);
  }
  await probe.destroy();

  // The timer of the watcher does not come round in this test, like that of a page that slept.
  adapter = await createJAdapter({ mode: 'rpc', chainId: CHAIN_ID, rpcUrl, watchPollMs: 600_000 });
  await adapter.deployStack();
  const env = createEmptyEnv(SEED);
  env.quietRuntimeLogs = true;
  setScenarioStorageEnabled(env, false);
  ensureSignerKeysFromSeed(env, ['2'], SEED);
  const signerId = deriveSignerAddressSync(SEED, '2').toLowerCase();
  const chain = createJReplica(env, NETWORK, adapter.addresses.depository);
  Object.assign(chain, { chainId: CHAIN_ID, watcherConfirmationDepth: 0, rpcs: [rpcUrl], contracts: { ...adapter.addresses } });
  attachLiveJAdapter(env, NETWORK, adapter);
  const { depository, entityRegistry } = adapter.addresses;
  const jurisdiction = createJurisdictionConfig(NETWORK, depository, entityRegistry, rpcUrl, CHAIN_ID);
  const signer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, signerId))).address;
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  const config = {
    mode: 'proposer-based' as const,
    threshold: 1n,
    validators: [signerId],
    shares: { [signerId]: 1n },
    jurisdiction,
  };
  const entity = createTestEntityImportRuntimeTx(env, { entityId, signerId, data: { isProposer: true, config } });
  await commitRuntimeInput(env, { runtimeTxs: [entity], entityInputs: [] });
  adapter.startWatching(env);
  await drainJWatcherBacklog(env, processRuntime);
  startRuntimeLoop(env);

  const provider = adapter.provider as ethers.JsonRpcProvider;
  const read = () => adapter!.getWatcherScanProgress!().scannedThroughHeight;
  const finalized = () => env.state.eReplicas.get(`${entityId}:${signerId}`)!.state.lastFinalizedJHeight;
  const mine = async (blocks: number) => {
    await provider.send('anvil_mine', [ethers.toQuantity(blocks)]);
    return Number(await provider.send('eth_blockNumber', []));
  };
  try {
    const before = read();
    const first = await mine(60);
    // It read a moment ago: a payment does not wait for the node.
    await readChainBeforePaying(env, NETWORK, { unlessReadWithinMs: 30_000 });
    expect(read()).toBe(before);
    Date.now = () => clock() + 3_600_000;
    await Promise.all([1, 2].map(() => readChainBeforePaying(env, NETWORK, { unlessReadWithinMs: 30_000 })));
    expect(read()).toBe(first);
    // What the wallet signs next stands on that block.
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs: [{ entityId, signerId, entityTxs: [{ type: 'chat', data: { from: signerId, message: 'awake' } }] }],
    });
    for (let i = 0; finalized() < first && i < 100; i++) await Bun.sleep(20);
    expect(finalized()).toBe(first);

    // The console asks every time. This wallet has no Account, so the payment itself ends there.
    const second = await mine(60);
    const session = { env, entityId, signerId, jurisdictionName: NETWORK } as CliSession;
    const payment = { to: '0x' + '77'.repeat(32), amount: 1n, tokenId: 1 };
    await expect(sendPayment(session, { ...payment, mode: 'instant' })).rejects.toThrow('No route');
    expect(read()).toBe(second);
  } finally {
    await stopRuntimeLoopAndWait(env, 5_000);
    await adapter.stopWatchingAndWait();
  }
}, 60_000);
