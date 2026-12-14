import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonRpcProvider } from 'ethers';
import { createRpcReceiptBatch } from '../../../../jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { until } from './fixture';

export const exhaustReceiptCache = async (
  directory: string,
  origin: string,
  token: string,
  provider: JsonRpcProvider,
  address: string,
  live: () => boolean,
) => {
  const events = (name: string) =>
    readFileSync(join(directory, 'gateway.log'), 'utf8')
      .split('\n')
      .filter(line => line.startsWith('USDC_RECEIPT_CACHE_IPC:') && line.includes(`"event":"${name}"`))
      .map(line => JSON.parse(line.slice(line.indexOf(':') + 1)));
  const block = (await provider.getLogs({ address, fromBlock: 1 }))[0]!;
  const target = { height: block.blockNumber, blockHash: block.blockHash };
  const expected = await provider.send('eth_getBlockReceipts', ['0x' + target.height.toString(16)]);
  const batch = createRpcReceiptBatch(origin + '/rpc', 'individual', undefined, undefined, token);
  const relay = new WebSocket(origin.replace('http:', 'ws:') + '/relay');
  try {
    await until('relay-upgrade', async () => relay.readyState === WebSocket.OPEN);
    for (let attempt = 0; attempt < 4; attempt++) {
      await until('cache-online', async () => events('ready').length > attempt);
      const pid = events('ready')[attempt].pid;
      const scope = batch.openRange!();
      const last = events('dispatch').length;
      process.kill(pid, 'SIGSTOP');
      const read = scope.batch.read([target]);
      try {
        await until('blocked-lookup', async () =>
          events('dispatch')
            .slice(last)
            .some(e => e.pid === pid && e.height === target.height && e.method === 'lookup'),
        );
      } finally {
        process.kill(pid, 'SIGKILL');
      }
      expect(await read).toEqual([expected]);
      await scope.settle(false);
      expect(live()).toBeTrue();
      expect(relay.readyState).toBe(WebSocket.OPEN);
    }
    await until('cache-exhausted', async () => events('exhausted').length === 1);
    expect(events('outage').filter(e => e.interrupted > 0)).toHaveLength(4);
    const final = batch.openRange!();
    expect(await final.batch.read([target])).toEqual([expected]);
    await final.settle(false);
    expect(live()).toBeTrue();
    expect(relay.readyState).toBe(WebSocket.OPEN);
  } finally {
    relay.close();
  }
};
