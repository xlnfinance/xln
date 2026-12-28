import { requireSuccessor } from './mainnet-observer';
import { observerExitCode } from '../full-node';
import { isTransientJAdapterStartupError } from '../../../core/jurisdiction/adapter/kernel/retry';
import { assertXlncCheckpoint, readNetworkRoot, requireXlncResponse, xlncEntry } from '../../../core/jurisdiction/adapter/kernel/xlnc-manifest';
import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id, toBeHex, ZeroHash } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import evidence from '../../../docs/evidence/xlnc-20261219/gas-lab.json';
import { buildDailyManifest, readVerifiedManifest, type DailyEntry } from '../../../core/jurisdiction/adapter/kernel/jurisdiction-root';
import { storeDailyRoot } from './daily-root';
import { dailyChains, dailySources } from './daily-rpc';

const header = evidence.fullBlockHeader;
const now = Number(header.timestamp) * 1000 + 90_000;
const day = 86_400_000;
const native: DailyEntry = {
  chainId: 391337, depository: toBeHex(1, 20), entityRegistry: toBeHex(2, 20), entityRegistryDeploymentBlock: 3,
  genesisHash: id('genesis'), number: Number(header.number), timestamp: Number(header.timestamp),
  hash: header.hash, stateRoot: header.stateRoot, totalDifficulty: header.totalDifficulty, finality: 'qbft',
};
const publicChain: DailyEntry = {
  ...native, chainId: 1, finality: 'finalized', genesisHash: id('public genesis'), totalDifficulty: null,
};
const tron: DailyEntry = {
  ...native, chainId: 3448148188, finality: 'tron-confirmed-rpc', genesisHash: id('tron genesis'),
  hash: toBeHex(native.number, 8) + '11'.repeat(24), stateRoot: null, totalDifficulty: null,
};

test('daily roots use canonical JSON, one order and no transport or operator fields', () => {
  const entries = [native, tron, publicChain];
  const manifest = buildDailyManifest(entries, now, null);
  const body = { entries: [publicChain, native, tron], generatedAt: new Date(now).toISOString(), previousRoot: null };
  expect(manifest).toEqual({ ...body, root: id(safeStringify(body)) });
  expect(buildDailyManifest([...entries].reverse(), now, null)).toEqual(manifest);
  expect(readVerifiedManifest(JSON.stringify(manifest), now)).toEqual(manifest);
  expect(readVerifiedManifest(safeStringify(manifest), now + day)).toEqual(manifest);
  expect(entries[0]).toBe(native);
  const raw = JSON.stringify(manifest);
  expect(() => readVerifiedManifest(raw, now - 1)).toThrow('DAILY_FUTURE');
  expect(() => readVerifiedManifest(raw, now + 2 * day)).toThrow('DAILY_STALE');
  expect(() => readVerifiedManifest(raw.replace(header.stateRoot, id('different')), now)).toThrow('DAILY_ROOT_MISMATCH');
  expect(() => readVerifiedManifest('{"root":null,' + raw.slice(1), now)).toThrow();
  expect(() => readVerifiedManifest(JSON.stringify({ ...manifest, rpc: 'private' }), now)).toThrow();
});

test('a service outage or clock difference keeps XLNC offline without ending wallet restoration', () => {
  const raw = safeStringify(buildDailyManifest([native], now, null));
  function canRetry(read: () => unknown) {
    try {
      read();
    } catch (error) {
      return isTransientJAdapterStartupError(error);
    }
    throw new Error('Expected the observation to be rejected');
  }
  expect(canRetry(() => requireXlncResponse(new Response(null, { status: 503 }), 'ROOT'))).toBe(true);
  expect(canRetry(() => requireXlncResponse(new Response(null, { status: 503 }), 'RPC'))).toBe(true);
  expect(canRetry(() => readNetworkRoot(raw, now - 1))).toBe(true);
  expect(canRetry(() => readNetworkRoot(raw, now + 2 * day))).toBe(true);
  expect(canRetry(() => readNetworkRoot(raw.replace(header.stateRoot, id('other')), now))).toBe(false);
  expect(readNetworkRoot(raw, now).entries).toEqual([native]);
});

test('desktop retries a site outage and clock skew but stops on corrupted daily evidence', () => {
  const raw = safeStringify(buildDailyManifest([native], now, null));
  const exit = (read: () => unknown) => {
    try {
      read();
    } catch (error) {
      return observerExitCode(error);
    }
    throw new Error('Expected startup to reject this observation');
  };
  expect(exit(() => requireXlncResponse(new Response(null, { status: 503 }), 'ROOT'))).toBe(75);
  expect(exit(() => readNetworkRoot(raw, now - 20 * 60_000))).toBe(75);
  expect(exit(() => readNetworkRoot(raw, now + 2 * day))).toBe(75);
  expect(exit(() => readVerifiedManifest(raw, now + 2 * day))).toBe(75);
  expect(exit(() => readNetworkRoot(raw.replace(header.stateRoot, id('conflict')), now))).toBe(65);
  expect(exit(() => readNetworkRoot('{', now))).toBe(65);
});

test('invalid evidence is refused even when its digest matches', () => {
  for (const entries of [
    [], [native, native], [native, publicChain],
    [{ ...native, stateRoot: ZeroHash }], [{ ...native, hash: native.genesisHash }],
    [{ ...native, genesisHash: null }], [{ ...native, depository: native.entityRegistry }],
    [{ ...native, entityRegistryDeploymentBlock: native.number + 1 }],
    [{ ...native, timestamp: native.timestamp - 3601 }], [{ ...native, timestamp: now / 1000 + 1 }],
    [{ ...native, totalDifficulty: '0x0' }], [{ ...native, totalDifficulty: null }],
    [{ ...native, finality: 'finalized' }], [{ ...publicChain, finality: 'latest' }],
    [{ ...tron, stateRoot: native.stateRoot }], [{ ...tron, txTrieRoot: id('transactions') }],
    [{ ...tron, hash: id('wrong height') }], [{ ...native, rpc: 'private' }],
    [native, { ...native, depository: toBeHex(4, 20), hash: id('other block') }],
  ]) {
    const body = { generatedAt: new Date(now).toISOString(), entries, previousRoot: null };
    expect(() => readVerifiedManifest(JSON.stringify({ ...body, root: id(safeStringify(body)) }), now)).toThrow();
  }
});

test('discovery covers each active deployment and never silently drops an incomplete one', () => {
  const active = {
    status: 'active', chainId: 31337, entityRegistryDeploymentBlock: 1, rpc: '/rpc',
    contracts: { depository: native.depository, entityRegistry: native.entityRegistry },
  };
  const inactive = { status: 'pending' };
  const config = (jurisdictions: unknown) => JSON.stringify({ jurisdictions });
  const base = 'http://127.0.0.1:8080';
  const [one, two] = dailySources(config({
    one: active, inactive, off: { status: 'disabled' }, two: { ...active, chainId: 31338, rpc: '/rpc2' },
  }), base);
  expect(one?.rpc).toBe(base + '/rpc');
  expect(two?.rpc).toBe(base + '/rpc2');
  expect(one?.deployment).toEqual({ ...active.contracts, chainId: 31337, entityRegistryDeploymentBlock: 1 });
  expect(() => dailySources(config({ inactive }), base)).toThrow('DAILY_EMPTY');
  expect(() => dailySources(config({ one: active, two: active }), base)).toThrow('DAILY_DUPLICATE_NETWORK');
  for (const invalid of [
    { contracts: {} }, { entityRegistryDeploymentBlock: undefined }, { genesisHash: ZeroHash },
    { mode: 'tron' }, { status: 'unrecognized' }, { chainId: 0 }, { rpc: '' },
  ]) expect(() => dailySources(config({ active, bad: { ...active, ...invalid } }), base)).toThrow();
});

const sourceRow = (entry: DailyEntry) => ({
  chainId: entry.chainId, genesisHash: entry.genesisHash, rpc: '/rpc/' + entry.chainId,
  entityRegistryDeploymentBlock: entry.entityRegistryDeploymentBlock,
  contracts: { depository: entry.depository, entityRegistry: entry.entityRegistry },
});
const secondStack = {
  contracts: { depository: toBeHex(3, 20), entityRegistry: toBeHex(4, 20) }, entityRegistryDeploymentBlock: 5,
};
const chainsFor = (jurisdictions: unknown) => dailyChains(JSON.stringify({ jurisdictions }), 'https://example.org');

test('the daily collector requires explicit XLNC activation, independent of whitespace or case', () => {
  const row = { ...sourceRow(native), chainId: 2050, rpc: '/rpc3' };
  const other = sourceRow(publicChain);
  for (const status of [undefined, null, 'disabled', 'pending']) {
    expect(chainsFor({ other, xlnc: { ...row, status } }).map(chain => chain.chainId)).toEqual([1]);
  }
  expect(chainsFor({ xlnc: { ...row, status: ' Active ' } })[0]?.chainId).toBe(2050);
});

test('one observation per chain includes every active deployment, even with a later genesis pin', () => {
  const rows = [publicChain, native, tron];
  const first = rows.map(entry => ({ ...sourceRow(entry), genesisHash: undefined }));
  const second = rows.map(entry => ({ ...sourceRow(entry), ...secondStack, rpc: 'https://example.org/rpc/' + entry.chainId }));
  const inactive = { ...sourceRow(tron), status: 'disabled', rpc: '/unused' };
  for (const order of [[...first, inactive, ...second], [...second, ...first]]) {
    const chains = chainsFor({ ...order });
    expect(chains).toHaveLength(rows.length);
    for (const entry of rows) {
      const chain = chains.find(row => row.chainId === entry.chainId);
      expect(chain?.genesisHash).toBe(entry.genesisHash);
      expect(chain?.deployments).toHaveLength(2);
      expect(chain?.deployments).toContainEqual({
        chainId: entry.chainId, depository: entry.depository, entityRegistry: entry.entityRegistry,
        entityRegistryDeploymentBlock: entry.entityRegistryDeploymentBlock,
      });
      expect(chain?.deployments).toContainEqual({
        chainId: entry.chainId, ...secondStack.contracts, entityRegistryDeploymentBlock: secondStack.entityRegistryDeploymentBlock,
      });
    }
  }
});

test('one chain cannot silently select an RPC, a native TRON host or a mainnet genesis pin from another row', () => {
  for (const entry of [native, publicChain, tron]) {
    const a = sourceRow(entry);
    const b = { ...a, ...secondStack };
    expect(() => chainsFor({ a, b: { ...b, rpc: '/other' } })).toThrow('DAILY_RPC_MISMATCH');
    expect(() => chainsFor({ a, b: { ...b, genesisHash: id('other') } })).toThrow('DAILY_GENESIS_MISMATCH');
  }
  const a = { ...sourceRow(tron), tronFullHost: '/full', tronSolidityHost: '/solid' };
  const b = { ...a, ...secondStack };
  expect(chainsFor({ a, b })).toHaveLength(1);
  for (const host of ['tronFullHost', 'tronSolidityHost']) {
    expect(() => chainsFor({ a, b: { ...b, [host]: '/other' } })).toThrow('DAILY_TRON_SOURCE_MISMATCH');
  }
  const pinned = { ...sourceRow(native), chainId: 2050, status: 'active' };
  const unpinned = { ...pinned, ...secondStack, genesisHash: undefined };
  expect(() => chainsFor({ pinned, unpinned })).toThrow('DAILY_MAINNET_PINS');
  expect(() => chainsFor({ unpinned, pinned })).toThrow('DAILY_MAINNET_PINS');
});

test('a daily update keeps the last complete file, chains across a skipped day and respects another writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xlnc-daily-'));
  try {
    const path = join(root, 'daily.json');
    const first = await storeDailyRoot(path, [native], now);
    const text = await readFile(path, 'utf8');
    expect(readVerifiedManifest(text, now)).toEqual(first);
    expect(await storeDailyRoot(path, [publicChain], now)).toEqual(first);
    const later = now + 2 * day;
    const next: DailyEntry = {
      ...native, timestamp: native.timestamp + 172800, hash: id('next'), number: native.number + 1,
      totalDifficulty: '0x' + (native.number + 2).toString(16),
    };
    await expect(storeDailyRoot(path, [], later)).rejects.toThrow('DAILY_EMPTY');
    await expect(storeDailyRoot(path, [{ ...next, genesisHash: id('other') }], later)).rejects.toThrow('DAILY_CHAIN_REGRESSION');
    await expect(storeDailyRoot(path, [{ ...next, entityRegistryDeploymentBlock: 4 }], later))
      .rejects.toThrow('DAILY_DEPLOYMENT_CHANGED');
    await writeFile(path + '.pending', 'reserved');
    await expect(storeDailyRoot(path, [next], later)).rejects.toThrow();
    expect(await readFile(path + '.pending', 'utf8')).toBe('reserved');
    await rm(path + '.pending');
    expect(await readFile(path, 'utf8')).toBe(text);
    const second = await storeDailyRoot(path, [next], later);
    expect(second.previousRoot).toBe(first.root);
    expect(readVerifiedManifest(await readFile(path, 'utf8'), later)).toEqual(second);
    await writeFile(path, 'broken');
    await expect(storeDailyRoot(path, [next], later)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('broken');
  } finally {
    await rm(root, { recursive: true });
  }
});

test('after sleep a missing checkpoint can catch up, but a conflicting block or genesis is terminal', () => {
  const origin = { number: '0x0', hash: native.genesisHash };
  const point = { number: '0x' + native.number.toString(16), hash: native.hash, stateRoot: native.stateRoot };
  const retry = (genesis: unknown, checkpoint: unknown) => {
    try {
      assertXlncCheckpoint(native, genesis, checkpoint);
    } catch (error) {
      return isTransientJAdapterStartupError(error);
    }
    throw new Error('Expected a missing or conflicting point to stop startup');
  };
  expect(retry(origin, null)).toBe(true);
  expect(retry({ ...origin, hash: ZeroHash }, null)).toBe(false);
  expect(retry(origin, { ...point, number: '0x0' })).toBe(false);
  expect(retry(origin, { ...point, hash: id('different block') })).toBe(false);
  expect(retry(origin, { ...point, stateRoot: ZeroHash })).toBe(false);
  expect(() => assertXlncCheckpoint(native, origin, point)).not.toThrow();
});

test('the observer rejects forks between adjacent days and binds checkpoint and deployment', () => {
  const entry = { ...native, chainId: 2050 };
  const start = buildDailyManifest([entry], now, null);
  const next = buildDailyManifest([{ ...entry, number: entry.number + 1, timestamp: entry.timestamp + 86_400,
    hash: id('block two'), totalDifficulty: '0x' + (entry.number + 2).toString(16) }], now + day, start);
  expect(xlncEntry(start, entry).stateRoot).toBe(entry.stateRoot);
  expect(() => xlncEntry(start, { ...entry, entityRegistry: toBeHex(98, 20) })).toThrow('NOT_IN_ROOT');
  expect(() => xlncEntry(start, { ...entry, depository: toBeHex(55, 20) })).toThrow('NOT_IN_ROOT');
  expect(() => xlncEntry(start, native)).toThrow('NOT_IN_ROOT');
  requireSuccessor(start, start);
  requireSuccessor(start, next);
  expect(() => requireSuccessor(next, start)).toThrow('CONTINUITY');
  expect(() => requireSuccessor(start, { ...next, previousRoot: id('different') })).toThrow('CONTINUITY');
});
