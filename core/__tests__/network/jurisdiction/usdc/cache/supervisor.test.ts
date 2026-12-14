import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';
import {
  decodeReply,
  decodeRequest,
} from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/ipc';
import { CacheIntegrityError } from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/rows';
import { startReceiptCache } from '../../../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/cache/supervisor';

const network = 421614;
const block = { height: 7, blockHash: '0x' + '1a'.repeat(32) };

test('IPC accepts only receipt operations, block identity and public receipt arrays', () => {
  const lookup = { method: 'lookup', id: 1, network, ...block } as const;
  const put = { ...lookup, method: 'put' as const, receipts: [] };
  expect(decodeRequest(lookup)).toEqual(lookup);
  expect(decodeRequest(put)).toEqual(put);
  for (const bad of [
    { ...lookup, provider: 'untrusted' },
    { ...put, vault: 'untrusted' },
    { ...put, authority: 'untrusted' },
    { ...lookup, network: 1 },
    { ...lookup, method: 'eth_getBlockReceipts' },
    { ...put, receipts: null },
    { ...lookup, blockHash: '0x1' },
    { ...lookup, height: 0 },
  ])
    expect(() => decodeRequest(bad)).toThrow('IPC_INVALID');
  const usage = { peakRssBytes: 1, compressedBytes: { 11155111: 0, 421614: 0 } };
  const reply = { kind: 'lookup', id: 1, usage, receipts: null } as const;
  expect(decodeReply(reply)).toEqual(reply);
  expect(() => decodeReply({ ...reply, token: 'untrusted' })).toThrow('IPC_INVALID');
});

const temporary = () => mkdtempSync(join(tmpdir(), 'xln-receipt-supervisor-'));
const until = async (condition: () => boolean) => {
  const end = performance.now() + 2_500;
  while (!condition()) {
    if (performance.now() >= end) throw new Error('RECEIPT_CACHE_LIFECYCLE_DEADLINE');
    await Bun.sleep(10);
  }
};

test('timeouts and child loss interrupt lookups, re-open persistence and exhaust a fixed restart budget', async () => {
  const directory = temporary();
  const cache = startReceiptCache(directory);
  try {
    expect(await cache.lookup(network, block)).toBeNull();
    expect(await cache.put(network, block, [])).toBe(true);
    for (let attempt = 0; attempt < 4; attempt++) {
      const pid = cache.pid()!;
      process.kill(pid, 'SIGSTOP');
      const read = cache.lookup(network, block);
      if (attempt) process.kill(pid, 'SIGKILL');
      expect(await read).toBeUndefined();
      expect(cache.ready()).toBe(false);
      if (attempt < 3) {
        await until(() => cache.ready());
        expect(cache.pid()).not.toBe(pid);
        expect(await cache.lookup(network, block)).toEqual([]);
      }
    }
    await until(() => !cache.pid());
    await Bun.sleep(600);
    expect(cache.pid()).toBeUndefined();
    expect(await cache.lookup(network, block)).toBeUndefined();
    await expect(cache.put(network, block, [])).rejects.toThrow('WRITE_UNAVAILABLE');
  } finally {
    await cache.close();
    rmSync(directory, { recursive: true });
  }
}, 15_000);

test('a stopped writer cannot strand shutdown, keep the lock or respawn', async () => {
  const directory = temporary();
  const cache = startReceiptCache(directory);
  try {
    expect(await cache.lookup(network, block)).toBeNull();
    const pid = cache.pid()!;
    process.kill(pid, 'SIGSTOP');
    const interrupted = Promise.allSettled([cache.put(network, block, [])]);
    await cache.close();
    expect((await interrupted)[0]?.status).toBe('rejected');
    expect(cache.pid()).toBeUndefined();
    expect(() => process.kill(pid, 0)).toThrow();
    const next = startReceiptCache(directory);
    try {
      expect(await next.lookup(network, block)).toBeNull();
      expect(await next.put(network, block, [])).toBe(true);
      expect(await next.lookup(network, block)).toEqual([]);
      expect(cache.pid()).toBeUndefined();
    } finally {
      await next.close();
    }
  } finally {
    await cache.close();
    rmSync(directory, { recursive: true });
  }
}, 8_000);

test('corrupt SSD startup is sticky across calls and never becomes an infrastructure outage', async () => {
  const directory = temporary();
  const damaged = new Level(directory);
  await damaged.put('bad-key', 'bad-value');
  await damaged.close();
  const cache = startReceiptCache(directory);
  try {
    await expect(cache.lookup(network, block)).rejects.toBeInstanceOf(CacheIntegrityError);
    await until(() => !cache.pid());
    await expect(cache.lookup(network, block)).rejects.toThrow('CACHE_KEY_INVALID');
    expect(cache.ready()).toBe(false);
  } finally {
    await cache.close();
    rmSync(directory, { recursive: true });
  }
});
