import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { HDNodeWallet, keccak256, Wallet } from 'ethers';

import { safeStringify } from '../../../protocol/serialization';
import { stopProcess, type ManagedChildProcess } from '../../../scripts/e2e/harness/e2e-managed-process';
import { acquireLocalTestPortLease } from '../../../scripts/e2e/harness/local-test-port-lease';
import { spawnChain } from '../../../support/process/owned-chain';

const CORE_ROOT = join(import.meta.dir, '../../..');
const REPO_ROOT = join(CORE_ROOT, '..');
const NO_CREATE2_INJECTION = '--disable-default-create2-deployer';
const CREATE2_DEPLOYER = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const STACK_DEPLOYER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SLOT_WRITER = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
// Runtime code: store calldata word 0 at slot 0 (PUSH0 CALLDATALOAD PUSH0 SSTORE STOP).
const SLOT_WRITER_INITCODE = '0x6005600c60003960056000f35f355f5500';
const SLOT_0 = `0x${'0'.repeat(64)}`;

const rpcCall = async (rpcUrl: string, method: string, params: unknown[] = []): Promise<unknown> => {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const payload = await response.json() as { result?: unknown; error?: { message?: string } };
  if (payload.error) throw new Error(`ANVIL_RELOAD_TEST_RPC:${method}:${payload.error.message || 'unknown'}`);
  return payload.result;
};

// Same persistence flags as scripts/operations/start-anvil.sh.
const startAnvil = async (port: number, root: string): Promise<ManagedChildProcess> => {
  const child = spawnChain([
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent',
    '--block-gas-limit', '60000000', '--prune-history', '128',
    '--state', join(root, 'anvil-state.json'), '--state-interval', '60', NO_CREATE2_INJECTION,
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: root } }) as ManagedChildProcess;
  const rpcUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if (await rpcCall(rpcUrl, 'eth_chainId') === '0x7a69') return child;
    } catch {
      // Not listening yet.
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`ANVIL_RELOAD_TEST_EXITED:code=${String(child.exitCode)}:signal=${String(child.signalCode)}`);
    }
    await Bun.sleep(50);
  }
  throw new Error('ANVIL_RELOAD_TEST_NOT_READY');
};

const stopWithStateDump = (child: ManagedChildProcess): Promise<void> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('ANVIL_RELOAD_TEST_SIGTERM_TIMEOUT')), 10_000);
  child.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
  child.kill('SIGTERM');
});

type HeadEvidence = { head: string; header: string; roots: string[]; create2Code: string; create2Proof: unknown };

// Binds every proof the J watcher would request at head to the head header.
const headEvidence = async (rpcUrl: string): Promise<HeadEvidence> => {
  const head = String(await rpcCall(rpcUrl, 'eth_blockNumber'));
  const block = await rpcCall(rpcUrl, 'eth_getBlockByNumber', [head, false]) as { stateRoot: string };
  const roots: string[] = [];
  let create2Proof: unknown = null;
  for (const address of [SLOT_WRITER, STACK_DEPLOYER, CREATE2_DEPLOYER]) {
    const proof = await rpcCall(rpcUrl, 'eth_getProof', [address, [SLOT_0], head]) as {
      accountProof: string[]; codeHash: string; storageHash: string; nonce: string; balance: string;
    };
    roots.push(keccak256(proof.accountProof[0]!).toLowerCase());
    if (address === CREATE2_DEPLOYER) {
      create2Proof = { codeHash: proof.codeHash, storageHash: proof.storageHash, nonce: proof.nonce, balance: proof.balance };
    }
  }
  return {
    head,
    header: block.stateRoot.toLowerCase(),
    roots,
    create2Code: String(await rpcCall(rpcUrl, 'eth_getCode', [CREATE2_DEPLOYER, head])),
    create2Proof,
  };
};

const sendAndMine = async (rpcUrl: string, tx: Record<string, string>): Promise<void> => {
  const txHash = String(await rpcCall(rpcUrl, 'eth_sendTransaction', [tx]));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const receipt = await rpcCall(rpcUrl, 'eth_getTransactionReceipt', [txHash]) as { status?: string } | null;
    if (receipt) {
      if (receipt.status !== '0x1') throw new Error(`ANVIL_RELOAD_TEST_TX_REVERTED:${txHash}:${String(receipt.status)}`);
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error(`ANVIL_RELOAD_TEST_RECEIPT_TIMEOUT:${txHash}`);
};

const writeSlots = async (rpcUrl: string): Promise<void> => {
  const word = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;
  await sendAndMine(rpcUrl, { from: STACK_DEPLOYER, data: SLOT_WRITER_INITCODE });
  await sendAndMine(rpcUrl, { from: STACK_DEPLOYER, to: SLOT_WRITER, data: word(7) });
  await sendAndMine(rpcUrl, { from: STACK_DEPLOYER, to: SLOT_WRITER, data: word(0) });
};

const expectReloadProvesHeader = async (prepare: (rpcUrl: string) => Promise<void>): Promise<HeadEvidence> => {
  const lease = await acquireLocalTestPortLease({ requiredOffsets: [0] });
  const port = lease.basePort;
  const root = await mkdtemp(join(tmpdir(), 'xln-anvil-state-reload-'));
  const rpcUrl = `http://127.0.0.1:${port}`;
  let child: ManagedChildProcess | null = null;
  try {
    child = await startAnvil(port, root);
    await prepare(rpcUrl);
    const live = await headEvidence(rpcUrl);
    expect(live.roots).toEqual([live.header, live.header, live.header]);
    await stopWithStateDump(child);
    child = await startAnvil(port, root);
    const reloaded = await headEvidence(rpcUrl);
    expect(reloaded).toEqual(live);
    return reloaded;
  } finally {
    if (child) await stopProcess(child, 3_000);
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    lease.release();
  }
};

// The J watcher binds every eth_getProof to the hash-bound header stateRoot.
// Anvil injects its CREATE2 deployer at process start (before loading
// --state) unless told not to, and anvil_reset drops it. A dump taken after a
// reset then reloaded as dump + deployer, so every Hub restored from a
// checkpoint fail-stopped with STATE_PROOF_NODE_HASH_MISMATCH (bootstrap
// soundcheck clone, 2026-10-26).
test('a persisted Anvil chain reloaded from --state proves its head header', async () => {
  const evidence = await expectReloadProvesHeader(writeSlots);
  expect(evidence.head).toBe('0x3');
  expect(evidence.create2Code).toBe('0x');
});

test('a chain reset with anvil_reset reloads from --state without gaining the CREATE2 deployer', async () => {
  const evidence = await expectReloadProvesHeader(async rpcUrl => {
    await writeSlots(rpcUrl);
    expect(await rpcCall(rpcUrl, 'anvil_reset')).toBeNull();
    expect(await rpcCall(rpcUrl, 'eth_blockNumber')).toBe('0x0');
    await writeSlots(rpcUrl);
  });
  expect(evidence.head).toBe('0x3');
  expect(evidence.create2Code).toBe('0x');
  expect(evidence.create2Proof).toEqual({
    codeHash: keccak256('0x'),
    storageHash: '0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
    nonce: '0x0',
    balance: '0x0',
  });
});

const testSources = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts')).map(name => join(dir, name));

const listSources = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (name === '__tests__' || name === 'node_modules' || name.startsWith('.')) return [];
    if (statSync(path).isDirectory()) return listSources(path);
    return /\.(ts|sh)$/.test(name) ? [path] : [];
  });

const ANVIL_SPAWN = /spawnChain\(\s*\[|spawn\(\s*(?:\[\s*)?(?:['"]anvil['"]|(?:args\.)?anvilBin)\s*,|\banvil --(?:host|port|silent|quiet)\b/;

test('every non-test Anvil start disables CREATE2 deployer injection', () => {
  const spawners = [
    ...listSources(CORE_ROOT),
    ...['scripts', 'cli', 'tools'].flatMap(dir => listSources(join(REPO_ROOT, dir))),
    join(REPO_ROOT, 'package.json'),
    join(REPO_ROOT, 'jurisdictions/package.json'),
  ]
    .filter(path => ANVIL_SPAWN.test(readFileSync(path, 'utf8')))
    .map(path => relative(REPO_ROOT, path))
    .sort();
  expect(spawners).toEqual([
    'core/scenarios/harness/boot.ts',
    'core/scripts/e2e/runners/run-e2e-parallel-isolated.ts',
    'core/scripts/e2e/runners/run-system-tests-parallel.ts',
    'core/scripts/operations/development/dev-anvil-stack.ts',
    'core/scripts/operations/settlement/rpc-settlement-anvil.ts',
    'jurisdictions/package.json',
    'scripts/dev/run-dev-child.sh',
    'scripts/operations/start-anvil.sh',
    'scripts/tron/ethereum-stand.ts',
  ]);
  for (const path of spawners) {
    const source = readFileSync(join(REPO_ROOT, path), 'utf8');
    const starts = source.split(ANVIL_SPAWN).length - 1;
    expect({ path, flags: source.split(NO_CREATE2_INJECTION).length - 1 >= starts }).toEqual({ path, flags: true });
  }
});

test('every chain of a test or a stand ends with its parent and keeps its state in its own folder', () => {
  const starts = (path: string): string[] => readFileSync(path, 'utf8').split(/\bspawn(?:TestProcess)?\(\s*\[?\s*(?=['"]anvil['"],|\[?anvil,)/).slice(1);
  const loose = [
    ...testSources(join(CORE_ROOT, '__tests__')),
    ...[CORE_ROOT, ...['scripts', 'cli', 'tools', 'jurisdictions/scripts', 'tests'].map(dir => join(REPO_ROOT, dir))].flatMap(listSources),
  ].filter(path => starts(path).some(start => !start.slice(0, 700).includes('--cache-path')));
  expect(loose.map(path => relative(REPO_ROOT, path))).toEqual([]);
});

test('a chain with its own mnemonic gives the public test accounts nothing and listens on loopback only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xln-anvil-keys-'));
  const lease = await acquireLocalTestPortLease({ requiredOffsets: [0] });
  const port = lease.basePort;
  const own = Wallet.createRandom();
  const mnemonicPath = join(root, 'chain.mnemonic');
  await writeFile(mnemonicPath, `${own.mnemonic!.phrase}\n`, { mode: 0o600 });
  const child = spawn('bash', [join(REPO_ROOT, 'scripts/operations/start-anvil.sh')], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, ANVIL_PORT: String(port), ANVIL_STATE: join(root, 'anvil-state.json'),
      ANVIL_LOG: join(root, 'anvil.log'), ANVIL_TMPDIR: join(root, 'tmp'), XLN_CHAIN_MNEMONIC_FILE: mnemonicPath,
    },
  }) as ManagedChildProcess;
  try {
    const rpcUrl = `http://127.0.0.1:${port}`;
    for (let attempt = 0; ; attempt += 1) {
      if (await rpcCall(rpcUrl, 'eth_chainId').catch(() => null) === '0x7a69') break;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('ANVIL_KEYS_TEST_EXITED');
      if (attempt === 200) throw new Error('ANVIL_KEYS_TEST_NOT_READY');
      await Bun.sleep(50);
    }
    const ownAccount = HDNodeWallet.fromPhrase(own.mnemonic!.phrase, undefined, "m/44'/60'/0'/0/0").address;
    const ownLastAccount = HDNodeWallet.fromPhrase(own.mnemonic!.phrase, undefined, "m/44'/60'/0'/0/9").address;
    expect(await rpcCall(rpcUrl, 'eth_accounts')).toEqual([]);
    const anvilCmd = spawnSync('ps', ['-p', String(child.pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
    expect(anvilCmd).not.toContain('--mnemonic');
    expect(anvilCmd).not.toContain(own.mnemonic!.phrase);
    expect(await rpcCall(rpcUrl, 'eth_getBalance', [STACK_DEPLOYER, 'latest'])).toBe('0x0');
    expect(BigInt(String(await rpcCall(rpcUrl, 'eth_getBalance', [ownAccount, 'latest'])))).toBeGreaterThan(0n);
    expect(BigInt(String(await rpcCall(rpcUrl, 'eth_getBalance', [ownLastAccount, 'latest'])))).toBeGreaterThan(0n);
    // The orchestrator empties the chain before it deploys the contracts; the keys must survive that.
    await rpcCall(rpcUrl, 'anvil_reset');
    expect(await rpcCall(rpcUrl, 'eth_getBalance', [STACK_DEPLOYER, 'latest'])).toBe('0x0');
    expect(BigInt(String(await rpcCall(rpcUrl, 'eth_getBalance', [ownAccount, 'latest'])))).toBeGreaterThan(0n);
    expect(BigInt(String(await rpcCall(rpcUrl, 'eth_getBalance', [ownLastAccount, 'latest'])))).toBeGreaterThan(0n);
    const listeners = spawnSync('sh', [join(REPO_ROOT, 'scripts/lib/lsof.sh'), '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).stdout;
    expect(listeners).toContain(`127.0.0.1:${port}`);
    expect(listeners).not.toContain(`*:${port}`);
  } finally {
    await stopProcess(child);
    await rm(root, { recursive: true, force: true });
    lease.release();
  }
}, 30_000);

test('a production chain never falls back to the public mnemonic', () => {
  const read = (env: Record<string, string>, state = '/var/lib/xln/jdb/anvil-state.json') => spawnSync('bash', [
    '-c', 'set -euo pipefail; source "$0"; xln_export_chain_mnemonic "$1" "$2"; echo started',
    join(REPO_ROOT, 'scripts/lib/start-common.sh'), REPO_ROOT, state,
  ], { encoding: 'utf8', env: { PATH: process.env['PATH'] ?? '', ...env }, input: 'test test test test test test test test test test test junk' });
  expect(read({})).toMatchObject({ status: 1, stdout: '' });
  expect(read({}, '/srv/xln/jdb/anvil-state.json')).toMatchObject({ status: 1, stdout: '' });
  expect(read({}, '/tmpdata/anvil-state.json')).toMatchObject({ status: 1, stdout: '' });
  expect(read({}, join(REPO_ROOT, 'data/anvil-state.json')).stdout).toBe('started\n');
  expect(read({ XLN_CHAIN_MNEMONIC_FILE: '/dev/stdin' })).toMatchObject({ status: 1, stdout: '' });
  expect(read({ XLN_CHAIN_MNEMONIC_FILE: '/nonexistent/chain.mnemonic' }).stdout).toBe('');
  expect(read({ XLN_CHAIN_MNEMONIC_FILE: '/dev/null' })).toMatchObject({ status: 1, stdout: '' });
});
