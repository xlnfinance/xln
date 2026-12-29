import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { id } from 'ethers';
import { observerArgs, observerDeadline, observerExitCode, observerSyncing, requireObserverBlock, waitForNode } from '../full-node';
import { RpcTransportUnavailableError } from '../../../core/protocol/errors/j-adapter-failure';
import { localRpc, nativeNetwork } from '../network';
import { safeStringify } from '../../../core/protocol/serialization';
import { collectValidatorReads, deployedOrigin, retryObserverRead } from './checkpoint';
import { MAINNET_OBSERVER } from './mainnet-observer';
import { installObserver, publishObserverFile } from './observer-files';

test('restarting with abandoned writes preserves the installed identity and publishes complete files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xlnc-restart-'));
  const dir = join(root, 'observer');
  const origin = id('test origin');
  try {
    for (const suffix of ['.installing', '.staging-orphan']) await mkdir(dir + suffix);
    await installObserver(dir, [], origin);
    const key = await readFile(join(dir, 'key'));
    for (const name of ['checkpoint-genesis.json', 'daily-root.json']) {
      const file = join(dir, name);
      await writeFile(file + '.next', 'interrupted');
      await mkdir(file + '.staging-orphan');
      await publishObserverFile(file, 'first');
      expect(await readFile(file, 'utf8')).toBe('first');
      await publishObserverFile(file, 'second');
      expect(await readFile(file, 'utf8')).toBe('second');
    }
    await installObserver(dir, [], origin);
    await expect(installObserver(dir, [], id('another chain'))).rejects.toThrow('OBSERVER_WRONG_DIRECTORY');
    expect((await readFile(join(dir, 'key'))).equals(key)).toBe(true);
    expect(await readFile(join(dir, 'daily-root.json'), 'utf8')).toBe('second');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only a local rehearsal expires while a full desktop is waiting for catch-up or fresh blocks', () => {
  const start = Date.now();
  expect(observerDeadline(nativeNetwork(true), start)).toBe(start + 600_000);
  expect(observerDeadline(MAINNET_OBSERVER, start)).toBeGreaterThan(start + 86_400_000);
});

test('the installed observer accepts configured DNS peers, keeping the rehearsal on loopback', () => {
  const main = observerArgs(MAINNET_OBSERVER, '/data', '/genesis');
  expect(main).toContain('--Xdns-enabled=true');
  expect(main).toContain('--rpc-http-port=19455');
  expect(main.some(arg => arg.startsWith('--rpc-http-cors-origins'))).toBe(false);
  const api = (env: Record<string, string>) => observerArgs(MAINNET_OBSERVER, '/data', '/genesis', env);
  expect(api({ XLNC_DESKTOP_ORIGIN: '*' })).toEqual(main);
  expect(() => api({ XLNC_DESKTOP: '1' })).toThrow('DESKTOP_ORIGIN');
  const desktop = (origin: string) => api({ XLNC_DESKTOP: '1', XLNC_DESKTOP_ORIGIN: origin });
  expect(desktop('http://127.0.0.1:61943')).toContain('--rpc-http-cors-origins=http://127.0.0.1:61943');
  for (const origin of ['', '*', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:8080/', 'https://example.org']) {
    expect(() => desktop(origin)).toThrow('DESKTOP_ORIGIN');
  }
  expect(main).toContain('--snapsync-synchronizer-pre-checkpoint-headers-only-enabled=true');
  expect(observerArgs(nativeNetwork(), '/data', '/genesis')).not.toContain('--Xdns-enabled=true');
});

test('a refused local checkpoint read retries without restarting the observer', async () => {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
  const failed = await localRpc(address.port, 'eth_getBlockByNumber', ['0x40', false]).catch((error: unknown) => error);
  const read = () => localRpc(address.port, 'eth_chainId');
  const offline = await collectValidatorReads([read(), read(), read(), read()]).catch((error: unknown) => error);
  expect(observerExitCode(offline)).toBe(75);
  const broken = await collectValidatorReads([read(), read(), read(), Promise.reject(new Error('XLNC_CHECKPOINT_GENESIS'))])
    .catch((error: unknown) => error);
  expect(observerExitCode(broken)).toBe(65);
  expect(retryObserverRead(failed)).toBe(true);
  expect(retryObserverRead(new Error('XLNC_HTTP_19455_503'))).toBe(true);
  expect(retryObserverRead(new Error('XLNC_RPC_eth_getBlockByNumber_19455'))).toBe(false);
  expect(retryObserverRead(new SyntaxError('invalid response'))).toBe(false);
  expect(retryObserverRead(new Error('XLNC_OBSERVER_ANCHOR'))).toBe(false);
});

test('a missing observer block may catch up but inconsistent checkpoint evidence stops startup', () => {
  const pin = { number: 64, hash: id('block'), genesisHash: id('origin'), totalDifficulty: '0x41', stateRoot: id('root') };
  const block = { number: '0x40', hash: pin.hash, stateRoot: pin.stateRoot };
  expect(() => requireObserverBlock(pin, null)).toThrow(RpcTransportUnavailableError);
  for (const raw of [{}, { ...block, hash: id('conflict') }, { ...block, number: '0x41' }, { ...block, stateRoot: id('other') }]) {
    expect(() => requireObserverBlock(pin, raw)).toThrow();
  }
  requireObserverBlock(pin, block);
  for (const reason of ['OBSERVER_ANCHOR', 'INSTALLATION_WRONG_GENESIS', 'OBSERVER_GENESIS_MISMATCH', 'ROOT_CONTINUITY', 'ROOT_ROLLBACK']) {
    expect(observerExitCode(new Error('XLNC_' + reason))).toBe(65);
  }
  expect(observerExitCode(new Error('XLNC_OBSERVER_EXIT:1'))).toBe(1);
});

test('the local observer waits only for complete Besu sync progress', () => {
  const progress = { startingBlock: '0x0', currentBlock: '0x12', highestBlock: '0x1f' };
  expect(observerSyncing(false)).toBe(false);
  expect(observerSyncing(progress)).toBe(true);
  expect(observerSyncing({ ...progress, pulledStates: '0x2a' })).toBe(true);
  for (const raw of [true, null, {}, [], { ...progress, currentBlock: 18 }, { ...progress, highestBlock: '0x' }]) {
    expect(() => observerSyncing(raw)).toThrow();
  }
});

test('cancelling an unfinished sync does not report a timeout or a ready height', async () => {
  const point = { number: 64, hash: id('block'), genesisHash: id('origin'), totalDifficulty: '0x41', stateRoot: id('root') };
  expect(await waitForNode(nativeNetwork(true), point, AbortSignal.abort())).toBeUndefined();
});

test('a pruned rehearsal binds both deployment records without fetching the genesis balance again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xlnc-origin-'));
  const network = nativeNetwork(true);
  const hash = id('origin');
  try {
    await writeFile(join(root, 'deployment.started'), hash);
    const commit = (genesisHash: string) =>
      writeFile(join(root, 'deployment.json'), safeStringify({ network: network.name, genesisHash }));
    await commit(hash);
    expect(await deployedOrigin(root, network)).toBe(hash);
    await expect(deployedOrigin(root, nativeNetwork())).rejects.toThrow('CHECKPOINT_DEPLOYMENT');
    await commit(id('different origin'));
    await expect(deployedOrigin(root, network)).rejects.toThrow('CHECKPOINT_DEPLOYMENT');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a changed installation refreshes both peer files before restart and preserves the node and roots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xlnc-rotate-'));
  const node = join(dir, 'observer');
  const genesis = id('same deployment');
  const original = ['enode://' + 'a'.repeat(128) + '@127.0.0.1:30301'];
  const replacement = ['enode://' + 'b'.repeat(128) + '@127.0.0.1:30302'];
  const read = (name: string) => readFile(join(node, name), 'utf8');
  const peers = 'static-nodes.json';
  const permissions = 'permissions_config.toml';
  try {
    await installObserver(node, original, genesis);
    const identity = await read('key');
    await mkdir(join(node, 'database'));
    for (const name of ['daily-root.json', 'checkpoint-genesis.json', 'database/state']) {
      await writeFile(join(node, name), 'preserved');
    }
    await installObserver(node, replacement, genesis);
    const checkReplacement = async () => {
      expect(await read(peers)).toBe(safeStringify(replacement));
      expect(await read(permissions)).toBe('nodes-allowlist=' + safeStringify(replacement) + '\n');
    };
    await checkReplacement();
    await expect(installObserver(node, original, id('different'))).rejects.toThrow('OBSERVER_WRONG_DIRECTORY');
    await checkReplacement();
    // Interrupt a refresh between the two files. The following launch repairs both.
    await writeFile(join(node, permissions), 'interrupted');
    await installObserver(node, replacement, genesis);
    await checkReplacement();
    expect(await read('key')).toBe(identity);
    for (const name of ['daily-root.json', 'checkpoint-genesis.json', 'database/state']) {
      expect(await read(name)).toBe('preserved');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
