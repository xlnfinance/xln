import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Level } from 'level';
import { until } from '../../../../market/startup/usdc-session/fixture';
import { positions, stand, trace, verify } from './stand';

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error;
    return true;
  }
};

test('a lost confirmation reply and interrupted write each finish the range once', async () => {
  const s = await stand();
  const lane = s.lanes[0]!;
  const front = trace(lane.chain.rpc);
  try {
    const gateway = await s.launch({ POC_RECEIPT_WRITE_LIMIT: '1' });
    const blocks = await positions(lane);
    const first = blocks[0]!.height;
    front.state.dropAck = true;
    const observed = await verify(lane, 'hub', first, first, { url: front.url });
    expect(observed.logs.length).toBeGreaterThan(0);
    expect(front.calls.filter(c => c.method === 'xln_settleReceipts')).toHaveLength(1);
    expect(lane.receipts()).toHaveLength(1);
    await gateway.wait('completed');
    const pid = gateway.pid();
    const result = await verify(lane, 'mm', first, blocks[2]!.height, { after: () => process.kill(pid, 'SIGSTOP') });
    expect(result.logs).toHaveLength(3);
    expect(lane.receipts()).toHaveLength(3);
    expect(gateway.events('skipped').at(-1)).toMatchObject({ reason: 'queue', writes: 1 });
    expect(gateway.events('dispatch').at(-1)).toMatchObject({ method: 'put', pid });
    process.kill(pid, 'SIGKILL');
    await gateway.wait('writeFailed');
    await gateway.wait('ready', 2);
    expect(lane.receipts()).toHaveLength(3);
    expect(await verify(lane, 'user', first, blocks[2]!.height)).toEqual(result);
    expect(lane.receipts()).toHaveLength(5);
    expect(
      gateway
        .events('lookup')
        .slice(-3)
        .filter(e => e.outcome === 'hit')
        .map(e => e.height),
    ).toEqual([first]);
  } finally {
    front.stop();
    await s.close();
  }
}, 30_000);

test('interrupted lookups retain archive pacing through timeout, child restart and exhaustion', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch({
      POC_RPC_READ_PACING: '1',
      POC_RPC_HEADER_INTERVAL_MS: '1',
      POC_RPC_RECEIPT_INTERVAL_MS: '120',
    });
    const lane = s.lanes[1]!;
    const blocks = await positions(lane);
    const read = () => verify(lane, 'mm', blocks[0]!.height, blocks.at(-1)!.height);
    const reference = await read();
    await gateway.wait('completed', 3);
    for (let attempt = 0; attempt < 4; attempt++) {
      const pid = gateway.pid();
      const count = gateway.events('dispatch').length;
      process.kill(pid, 'SIGSTOP');
      const lookup = read();
      await gateway.wait('dispatch', count + 3);
      if (attempt) process.kill(pid, 'SIGKILL');
      expect(await lookup).toEqual(reference);
      expect(gateway.events('outage').at(-1)).toMatchObject({ pid, interrupted: 3 });
      if (!attempt) expect(gateway.events('outage')[0].reason).toBe('lookup-timeout');
      expect(lane.receipts()).toHaveLength((attempt + 2) * 3);
      if (attempt === 3) break;
      await gateway.wait('ready', attempt + 2);
      expect(gateway.pid()).not.toBe(pid);
      expect(await read()).toEqual(reference);
      expect(lane.receipts()).toHaveLength((attempt + 2) * 3);
    }
    await gateway.wait('exhausted');
    expect(await read()).toEqual(reference);
    expect(gateway.events('lookup').filter(e => e.outcome === 'miss')).toHaveLength(3);
    expect(gateway.events('restart')).toHaveLength(3);
    expect(lane.receipts()).toHaveLength(18);
    const times = gateway
      .logs()
      .split('\n')
      .filter(l => l.startsWith('USDC_PREFLIGHT_PACED_RECEIPT:'))
      .map(line => JSON.parse(line.slice(line.indexOf(':') + 1)).sentAt);
    expect(times).toHaveLength(18);
    expect(Math.min(...times.slice(1).map((t, i) => t - times[i]))).toBeGreaterThanOrEqual(115);
  } finally {
    await s.close();
  }
}, 45_000);

test('Gateway termination and parent loss with dispatched writes release the LevelDB lock and leave one owner', async () => {
  const s = await stand();
  try {
    const lane = s.lanes[1]!;
    const blocks = await positions(lane);
    let gateway = await s.launch({
      XLN_RUNTIME_SEED: 'private-test-marker',
      XLN_BRAINVAULT_OWNER_PATH: '/private-test-marker',
      POC_HYPERSYNC_TOKEN: 'private-test-marker',
      XLN_RADAPTER_AUTH_SEED: 'private-test-marker',
    });
    for (const [i, signal] of (['SIGTERM', 'SIGKILL'] as const).entries()) {
      const pid = gateway.pid();
      expect(gateway.events('ready')[0].envKeys).toEqual([]);
      expect(gateway.logs()).not.toContain('private-test-marker');
      const { height } = blocks[i]!;
      const range = await verify(lane, 'user', height, height, { after: () => process.kill(pid, 'SIGSTOP') });
      expect(gateway.events('dispatch').at(-1)).toMatchObject({ method: 'put', height, pid });
      const now = performance.now();
      try {
        await gateway.stop(signal);
      } finally {
        if (!gone(pid)) process.kill(pid, 'SIGCONT');
      }
      await until('orphan', async () => gone(pid));
      expect(performance.now() - now).toBeLessThan(4_000);
      expect(gateway.events('restart')).toHaveLength(0);
      if (signal === 'SIGTERM') {
        expect(gateway.process.exitCode).toBe(0);
        expect(gateway.events('shutdown')).toMatchObject([{ bytes: 0, writes: 0, identifiers: 0 }]);
      }
      gateway = await s.launch();
      expect(gateway.events('ready')[0].attempt).toBe(0);
      expect(await verify(lane, 'mm', height, height)).toEqual(range);
      expect(await verify(lane, 'hub', height, height)).toEqual(range);
      expect(gateway.events('lookup').at(-1).outcome).toBe('hit');
    }
  } finally {
    await s.close();
  }
}, 30_000);

test('corrupt compressed length is an integrity failure and never triggers a provider refetch', async () => {
  const s = await stand();
  try {
    const gateway = await s.launch();
    const lane = s.lanes[0]!;
    const { height } = (await positions(lane))[0]!;
    await verify(lane, 'user', height, height);
    await gateway.wait('completed');
    await gateway.stop();
    const db = new Level<Buffer, Buffer>(join(s.fixture.root, 'watcher-receipts', 'receipts.level'), {
      keyEncoding: 'buffer',
      valueEncoding: 'buffer',
    });
    try {
      const [key, value] = (await db.iterator().all())[0]!;
      value.writeUInt32BE(0xffff_ffff, 32);
      await db.put(key, value);
    } finally {
      await db.close();
    }
    const broken = await s.launch({}, 'integrity');
    await expect(verify(lane, 'mm', height, height)).rejects.toThrow('J_WATCHER_RECEIPT_CACHE_INTEGRITY');
    expect(lane.receipts()).toHaveLength(1);
    expect(broken.events('upstream')).toHaveLength(0);
    expect(broken.events('restart')).toHaveLength(0);
  } finally {
    await s.close();
  }
}, 30_000);
