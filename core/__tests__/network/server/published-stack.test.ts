import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';

import { BRAINVAULT_V1_SPEC_ID } from '../../../../brainvault/src/core/primitives/spec';
import { refusedStackReason } from '../../../../packages/npm/xlnfinance/lib/retired-store.js';
import { safeStringify } from '../../../protocol/serialization';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../jurisdiction/adapter';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter/kernel/factory';
import { assertPublishedChain, assertPublishedContractStack } from '../../../node/api/server/rpc/stack-probe';
import { reservePort } from '../../helpers/process/free-port';
import { spawnChain } from '../../../support/process/owned-chain';

const REPOSITORY = resolve(import.meta.dir, '../../../..');
const template = await Bun.file(join(REPOSITORY, 'packages/npm/xlnfinance/config/jurisdictions.json')).json();
const root = mkdtempSync(join(tmpdir(), 'xln-published-stack-'));
let anvil: ChildProcess;
let rpcUrl = '';
/** Deployed by the operator. A stranger's node signs with another key and may not mint. */
let operator: JAdapter;

beforeAll(async () => {
  const port = await reservePort();
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawnChain(['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--block-gas-limit', '60000000', '--silent'],
    { stdio: 'ignore' });
  const provider = createXlnJsonRpcProvider(rpcUrl);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await provider.send('eth_chainId', []).then(() => true, () => false)) break;
    await Bun.sleep(50);
  }
  const key = ethers.id('operator of the published stack');
  await provider.send('anvil_setBalance', [new ethers.Wallet(key).address, ethers.toQuantity(ethers.parseEther('1000'))]);
  await provider.destroy();
  operator = await createJAdapter({ mode: 'rpc', chainId: 31337, rpcUrl, privateKey: key });
  await operator.deployStack();
}, 120_000);

afterAll(async () => {
  await operator?.close();
  anvil?.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

const network = (contracts: JAdapter['addresses'], chainId = 31337) => ({
  ...template,
  jurisdictions: {
    arrakis: {
      ...template.jurisdictions.arrakis, chainId, rpc: rpcUrl, contracts,
      entityRegistryDeploymentBlock: operator.entityRegistryDeploymentBlock,
    },
  },
});

/** The published test vector of BIP-39. */
const OWNER_PHRASE = `${'abandon '.repeat(23)}art`;
const OWNER = ethers.HDNodeWallet.fromPhrase(OWNER_PHRASE);
const RUNTIME_SEED = 'seed of a stranger '.repeat(4);

/** What the next start of this store finds. Another version may compute other hashes for the frames that it repeats. */
const readStore = (dir: string) => {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { readdirSync } from 'node:fs';
    import { loadEnvFromDB } from '${join(REPOSITORY, 'core/runtime')}';
    import { registerSignerKey } from '${join(REPOSITORY, 'core/account/crypto')}';
    registerSignerKey(process.env.XLN_RUNTIME_SEED, '${OWNER.address.toLowerCase()}', Buffer.from('${OWNER.privateKey.slice(2)}', 'hex'));
    const wal = readdirSync(process.env.XLN_DB_PATH).find(name => name.endsWith('-wal'));
    const env = await loadEnvFromDB(wal.slice(0, -4), process.env.XLN_RUNTIME_SEED);
    const [{ entityId, state }] = env.state.eReplicas.values();
    console.log('STORE=' + JSON.stringify({
      entityId, height: env.state.height, repeated: env.__replayMeta.replayedFrameCount, reserve: String(state.reserves.get(1) ?? 0),
    }));
    process.exit(0);
  `], { cwd: REPOSITORY, env: { PATH: process.env['PATH'], HOME: dir, XLN_DB_PATH: join(dir, 'db'), XLN_RUNTIME_SEED: RUNTIME_SEED }, stdout: 'pipe', stderr: 'pipe' });
  const output = `${child.stdout}${child.stderr}`;
  const store = /STORE=(.*)/.exec(output)?.[1];
  if (!store) throw new Error(output);
  return JSON.parse(store) as { entityId: string; height: number; repeated: number; reserve: string };
};

/** The same process and settings as the launcher uses for a person. */
const startNode = async (
  published: ReturnType<typeof network> | null,
  stop: 'SIGKILL' | 'SIGTERM' = 'SIGKILL',
  dir = mkdtempSync(join(root, 'node-')),
  whileReady: (log: string) => Promise<unknown> = async () => undefined,
) => {
  const jurisdictions = join(dir, 'jurisdictions.json');
  writeFileSync(jurisdictions, safeStringify(published ?? template));
  const owner = join(dir, 'brainvault-owner.json');
  writeFileSync(owner, safeStringify({
    version: 1, specId: BRAINVAULT_V1_SPEC_ID, mnemonic24: OWNER_PHRASE,
    ethereumAddress: OWNER.address.toLowerCase(),
  }), { mode: 0o600 });
  const port = await reservePort();
  const log = join(dir, 'daemon.log');
  const logFile = openSync(log, 'a');
  const logStart = fstatSync(logFile).size;
  const child = Bun.spawn([process.execPath, '--no-env-file', join(REPOSITORY, 'core/node/api/server/index.ts'), '--host', '127.0.0.1', '--port', String(port)], {
    cwd: REPOSITORY,
    env: {
      XLN_STORAGE_HISTORY_PATH: join(dir, 'storage-health-history.json'),
      PATH: process.env['PATH'], HOME: dir, NODE_ENV: 'production', USE_ANVIL: 'true', XLN_LOCAL_SIMULATION: 'false',
      ANVIL_RPC: rpcUrl, XLN_JURISDICTIONS_PATH: jurisdictions, XLN_DB_PATH: join(dir, 'db'), XLN_BRAINVAULT_OWNER_PATH: owner,
      XLN_RUNTIME_SEED: RUNTIME_SEED, XLN_RADAPTER_AUTH_SEED: 'auth of a stranger '.repeat(4), XLN_RADAPTER_REQUIRE_AUTH_SEED: '1',
      XLN_LOCAL_CONTROL_TOKEN: 'c'.repeat(64), XLN_LOCAL_INSTANCE_ID: 'd'.repeat(32), XLN_SKIP_SERVER_BOOTSTRAP: '1',
      RELAY_URL: `ws://127.0.0.1:${port}/relay`,
      ...(published ? { XLN_USE_PREDEPLOYED_ADDRESSES: 'true', XLN_PREDEPLOYED_JURISDICTION_KEY: 'arrakis' } : {}),
    },
    stdout: logFile, stderr: logFile,
  });
  let ready = false;
  for (let attempt = 0; attempt < 240 && !ready && child.exitCode === null; attempt += 1) {
    ready = await fetch(`http://127.0.0.1:${port}/api/local-pairing/status`).then(async response => (await response.json()).ready === true, () => false);
    if (!ready) await Bun.sleep(250);
  }
  if (ready) await whileReady(log);
  child.kill(stop);
  const exitCode = await child.exited;
  closeSync(logFile);
  return { dir, exitCode, ready, log: readFileSync(log, 'utf8').slice(logStart), reason: refusedStackReason({ log }, { logStart }) };
};

const connect = (contracts: JAdapter['addresses']) => createJAdapter({
  mode: 'rpc', chainId: 31337, rpcUrl,
  fromReplica: { chainId: 31337, contracts, entityRegistryDeploymentBlock: operator.entityRegistryDeploymentBlock },
});

test("a stranger's node starts on published contracts that it may not administer", async () => {
  const stranger = await connect({ ...operator.addresses });
  try {
    expect(await stranger.signer.getAddress()).toBe(new ethers.Wallet(DEFAULT_PRIVATE_KEY).address);
    await expect(stranger.depository.mintToReserve.estimateGas(ethers.id('entity'), 1n, 1n)).rejects.toThrow();
    await assertPublishedContractStack(stranger);
  } finally {
    await stranger.close();
  }
  const node = await startNode(network({ ...operator.addresses }));
  expect(node.ready, node.log).toBeTrue();
}, 120_000);

test('a node refuses addresses that hold no contracts or other contracts, in words for a person', async () => {
  const empty = await startNode(network({ ...operator.addresses, depository: `0x${'12'.repeat(20)}` }));
  expect(empty.ready).toBeFalse();
  expect(empty.reason, empty.log).toBe('There are no contracts at the published addresses.');

  const other = await startNode(network({ ...operator.addresses, clauseEvaluator: operator.addresses.account }));
  expect(other.ready).toBeFalse();
  expect(other.reason, other.log).toBe('The published Depository works with another ClauseEvaluator than the published one.');
}, 120_000);

test('a node refuses contracts of another version', async () => {
  const stranger = await connect({ ...operator.addresses });
  const provider = createXlnJsonRpcProvider(rpcUrl);
  const { depository } = stranger.addresses;
  const code = await provider.getCode(depository);
  try {
    const selector = stranger.depository.interface.getFunction('processBatch').selector.slice(2);
    await provider.send('anvil_setCode', [depository, code.replaceAll(selector, 'deadbeef')]);
    await expect(assertPublishedContractStack(stranger)).rejects.toThrow('has another version than this program: it does not know processBatch');
  } finally {
    await provider.send('anvil_setCode', [depository, code]);
    await provider.destroy();
    await stranger.close();
  }
});

test('a node refuses contracts that were published for another chain', async () => {
  expect(() => assertPublishedChain(31337, 31337)).not.toThrow();
  const node = await startNode(network({ ...operator.addresses }, 11155111));
  expect(node.ready).toBeFalse();
  expect(node.reason, node.log).toBe('The chain server runs chain 31337, but the published contracts are on chain 11155111.');
}, 120_000);

test('a node without published addresses still deploys its own stack', async () => {
  const node = await startNode(null);
  expect(node.ready, node.log).toBeTrue();
  expect(node.log).toContain('anvil.contracts.deployed');
}, 120_000);

test('a stopped node leaves a checkpoint, so that another version has no frame to repeat', async () => {
  const published = network({ ...operator.addresses });
  const { dir } = await startNode(published);
  const { entityId } = readStore(dir);
  const finalized = (log: string) => readFileSync(log, 'utf8').split('history.finalized_by_entity').length;
  const deposit = async (log: string) => {
    const before = finalized(log);
    await (await operator.depository.mintToReserve(entityId, 1n, 1_000n)).wait();
    const provider = createXlnJsonRpcProvider(rpcUrl);
    // The node takes an event over only after some more blocks.
    await provider.send('anvil_mine', ['0x20']);
    await provider.destroy();
    for (let attempt = 0; attempt < 120 && finalized(log) === before; attempt += 1) await Bun.sleep(250);
    expect(finalized(log)).toBeGreaterThan(before);
    await Bun.sleep(1_000);
  };
  // The control: a killed node leaves frames that only the version which wrote them is sure to repeat.
  const second = await startNode(published, 'SIGKILL', dir, deposit);
  expect(second.ready, second.log).toBeTrue();
  const killed = readStore(dir);
  expect(killed.reserve).toBe('1000');
  expect(killed.repeated).toBeGreaterThan(0);

  const stopped = await startNode(published, 'SIGTERM', dir, deposit);
  expect(stopped.ready, stopped.log).toBeTrue();
  expect(stopped.exitCode, stopped.log).toBe(0);
  const store = readStore(dir);
  expect(store.reserve).toBe('2000');
  expect(store.repeated).toBe(0);
}, 120_000);
