import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, type JsonRpcProvider } from 'ethers';

import { generateLazyEntityId } from '../../../../entity/factory';
import { CROSS_J_LEG_MARGIN } from '../../../../extensions/cross-j/deadlines';
import { createJAdapter, createXlnJsonRpcProvider, type JAdapter } from '../../../../jurisdiction/adapter';
import { getJurisdictionStackId } from '../../../../jurisdiction/machine/jurisdiction-stack';
import { runWatchtowerSweep } from '../../../../node/watchtower/action';
import { offerRevealPorts } from '../../../../node/watchtower/client';
import {
  MAX_REVEAL_PORT_SECONDS,
  revealPortDeadline,
  revealPortOrderKey,
  type RevealPortOrder,
} from '../../../../node/watchtower/reveal-port';
import {
  startStandaloneWatchtowerServer,
  type StandaloneWatchtowerOptions,
  type StandaloneWatchtowerServer,
} from '../../../../node/watchtower/standalone-server';
import { encodeSignedAmount } from '../../../../protocol/crypto/abi-money';
import { buildHashLadderProof, revealHashLadder } from '../../../../protocol/htlc/hash-ladder';
import { ladderHashForPull, revealWitness } from '../../../../protocol/htlc/registry-slot';
import { safeStringify } from '../../../../protocol/serialization';
import { startShortfallDispute, type DisputeParty } from '../../../fixtures/jurisdiction/real-dispute-shortfall';

/** Real contracts on two real chains. The tower knows a ladder, two stacks and a deadline, and holds nobody's key. */
type Chain = { process: ChildProcess; provider: JsonRpcProvider; adapter: JAdapter; rpcUrl: string; stackId: string };

const root = mkdtempSync(join(tmpdir(), 'xln-reveal-port-'));
const recordPath = join(root, 'jurisdictions.json');
const previousRecordPath = process.env['XLN_JURISDICTIONS_PATH'];
const towerKey = Wallet.createRandom().privateKey;
const towerAddress = new Wallet(towerKey).address;
const towers: StandaloneWatchtowerServer[] = [];
let source: Chain;
let target: Chain;
let towerCount = 0;

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(error => {
      if (error || !address || typeof address === 'string') reject(error ?? new Error('FREE_PORT_UNAVAILABLE'));
      else resolve(address.port);
    });
  });
});

const until = async (label: string, done: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!await done().catch(() => false)) {
    if (Date.now() > deadline) throw new Error(`TIMEOUT:${label}`);
    await Bun.sleep(100);
  }
};

const startChain = async (chainId: number): Promise<Chain> => {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child = spawn('anvil', [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId), '--block-gas-limit', '60000000',
  ], { stdio: 'ignore', env: { ...process.env, TMPDIR: root } });
  const provider = createXlnJsonRpcProvider(rpcUrl, chainId);
  await until(`chain ${chainId}`, async () => Number(await provider.send('eth_chainId', [])) === chainId);
  const adapter = await createJAdapter({ mode: 'rpc', chainId, rpcUrl });
  await adapter.deployStack();
  await provider.send('anvil_setBalance', [towerAddress, `0x${(10n ** 18n).toString(16)}`]);
  const stackId = getJurisdictionStackId({ chainId, depositoryAddress: adapter.addresses.depository });
  return { process: child, provider, adapter, rpcUrl, stackId };
};

const writeRecord = (chains: Chain[]): void => writeFileSync(recordPath, safeStringify({
  version: '1',
  lastUpdated: '2026-12-22T00:00:00.000Z',
  jurisdictions: Object.fromEntries(chains.map(({ adapter, rpcUrl }) => [`chain-${adapter.chainId}`, {
    name: `Chain ${adapter.chainId}`, chainId: adapter.chainId, blockTimeMs: 1_000, rpc: rpcUrl, explorer: '',
    currency: 'ETH', status: 'active',
    contracts: { depository: adapter.addresses.depository, entityRegistry: adapter.addresses.entityRegistry },
  }])),
  defaults: { timeout: 30_000, retryAttempts: 3, gasLimit: 1_000_000 },
}));

const startTower = (options: Partial<StandaloneWatchtowerOptions> = {}): StandaloneWatchtowerServer => {
  towerCount += 1;
  const tower = startStandaloneWatchtowerServer({
    host: '127.0.0.1', port: 0, towerId: 'reveal-port', dbPath: join(root, `tower-${towerCount}`), towerPrivateKey: towerKey,
    // The tests below sweep by hand, at the hour they choose.
    enableLastResortAgent: true, sweepIntervalMs: 3_600_000, allowedRpcUrls: [source.rpcUrl, target.rpcUrl],
    ...options,
  });
  towers.push(tower);
  return tower;
};

const urlOf = (tower: StandaloneWatchtowerServer): string => `http://127.0.0.1:${tower.server.port}`;

const accept = async (tower: StandaloneWatchtowerServer, order: unknown): Promise<Record<string, unknown>> => {
  const response = await fetch(`${urlOf(tower)}/api/tower/reveal-port`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: safeStringify(order),
  });
  return await response.json() as Record<string, unknown>;
};

const sweepAt = (tower: StandaloneWatchtowerServer, seconds: number, allowedRpcUrls = [source.rpcUrl, target.rpcUrl]) =>
  runWatchtowerSweep(tower.store, { towerPrivateKey: towerKey, allowedRpcUrls, now: () => seconds * 1_000 });

const chainTime = async (): Promise<number> => Math.max(
  Math.floor(Date.now() / 1_000),
  ...await Promise.all([source, target].map(async ({ provider }) => (await provider.getBlock('latest'))!.timestamp)),
);

const makeSwap = async (seed: string) => {
  const ladder = buildHashLadderProof(`reveal-port:${seed}`);
  const order: RevealPortOrder = {
    fullHash: ladder.fullHash, partialRoot: ladder.partialRoot,
    sourceDeadline: await chainTime() + 600, source: source.stackId, target: target.stackId,
  };
  /** Whoever calls this is nobody special: the registry asks no signature on either chain. */
  const reveal = async (chain: Chain, fillRatio: number): Promise<void> => {
    const deadline = chain === source ? order.sourceDeadline : revealPortDeadline(order);
    const witness = revealWitness(revealHashLadder(ladder, fillRatio));
    const { fullHash, partialRoot } = order;
    await (await chain.adapter.depository.registerHashLadderReveal({ fullHash, partialRoot, deadline, witness })).wait();
  };
  const paidRatio = async (): Promise<number> => Number(
    await target.adapter.depository.hashLadderReveals(ladderHashForPull(order), revealPortDeadline(order)),
  );
  return { order, reveal, paidRatio };
};

const towerTransactions = (): Promise<number> => target.provider.getTransactionCount(towerAddress, 'pending');

beforeAll(async () => {
  [source, target] = await Promise.all([startChain(31_337), startChain(31_338)]);
  process.env['XLN_JURISDICTIONS_PATH'] = recordPath;
}, 60_000);

beforeEach(() => writeRecord([source, target]));

afterAll(async () => {
  if (previousRecordPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
  else process.env['XLN_JURISDICTIONS_PATH'] = previousRecordPath;
  await Promise.all(towers.map(tower => tower.close()));
  for (const chain of [source, target]) {
    if (!chain) continue;
    await chain.adapter.close();
    chain.provider.destroy();
    chain.process.kill('SIGKILL');
  }
  rmSync(root, { recursive: true, force: true });
});

describe('a watchtower carries a hash-ladder reveal to the second chain', () => {
  test('a running tower carries a reveal by itself once the Source registry closes', async () => {
    const { order, reveal, paidRatio } = await makeSwap('schedule');
    const tower = startTower({ sweepIntervalMs: 1_000 });
    expect(await offerRevealPorts(new Map([['swap', order]]), [urlOf(tower)])).toEqual(new Set(['swap']));
    await reveal(source, 0xffff);
    expect(await paidRatio()).toBe(0);
    try {
      setSystemTime((order.sourceDeadline + 1) * 1_000);
      await until('ported reveal', async () => await paidRatio() === 0xffff);
    } finally {
      setSystemTime();
    }
  }, 15_000);

  test('nothing is sent before the Source registry closes, and one reveal is paid for once', async () => {
    const { order, reveal, paidRatio } = await makeSwap('once');
    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0x1234);
    const before = await towerTransactions();
    expect(await sweepAt(tower, order.sourceDeadline)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    expect(await paidRatio()).toBe(0x1234);
    // The wallet comes back and sends the same order again.
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    expect(await sweepAt(tower, order.sourceDeadline + 60)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await sweepAt(tower, revealPortDeadline(order) + 1)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await towerTransactions()).toBe(before + 1);
  });

  test('a swap that was never revealed costs nothing', async () => {
    const { order, paidRatio } = await makeSwap('silent');
    const tower = startTower();
    await accept(tower, order);
    const before = await towerTransactions();
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await paidRatio()).toBe(0);
    expect(await towerTransactions()).toBe(before);
  });

  test('a lower reveal of a stranger on the second chain does not lower the payout', async () => {
    const { order, reveal, paidRatio } = await makeSwap('stranger');
    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0x8000);
    await reveal(target, 0x0001);
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x8000);
  });

  test('a higher Source reveal that lands after the first port is carried too', async () => {
    const { order, reveal, paidRatio } = await makeSwap('raise');
    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0x0fff);
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
    await reveal(source, 0x2fff);
    expect(await sweepAt(tower, order.sourceDeadline + 30)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x2fff);
  });

  test('a restarted tower waits for the transaction it already sent', async () => {
    const { order, reveal, paidRatio } = await makeSwap('restart');
    const dbPath = join(root, 'restarted-tower');
    const first = startTower({ dbPath });
    await accept(first, order);
    await reveal(source, 0x4321);
    const before = await towerTransactions();
    await target.provider.send('evm_setAutomine', [false]);
    try {
      expect(await sweepAt(first, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
      await first.close();
      const second = startTower({ dbPath });
      expect(await accept(second, order)).toMatchObject({ ok: true });
      expect(await sweepAt(second, order.sourceDeadline + 30)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(await towerTransactions()).toBe(before + 1);
    } finally {
      await target.provider.send('evm_mine', []);
      await target.provider.send('evm_setAutomine', [true]);
    }
    expect(await paidRatio()).toBe(0x4321);
  });

  test('an endpoint that is dead or serves another chain does not stop it', async () => {
    const { order, reveal, paidRatio } = await makeSwap('endpoints');
    const urls = [`http://127.0.0.1:${await freePort()}`, target.rpcUrl, source.rpcUrl];
    const tower = startTower({ allowedRpcUrls: urls });
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    await reveal(source, 0x0010);
    expect(await sweepAt(tower, order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x0010);
  });

  test('a contract that left the record of this deployment is never paid for', async () => {
    const { order, reveal, paidRatio } = await makeSwap('retired');
    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0x7000);
    const before = await towerTransactions();
    writeRecord([source]);
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
    expect(await paidRatio()).toBe(0);
    expect(await towerTransactions()).toBe(before);
  });

  test('an order is refused when this tower could not carry it out', async () => {
    const { order } = await makeSwap('refused');
    const tower = startTower();
    const refusal = async (changed: Record<string, unknown>, by = tower) => (await accept(by, { ...order, ...changed }))['error'];
    const now = await chainTime();
    expect(await refusal({ target: `stack:31338:0x${'ab'.repeat(20)}` })).toStartWith('WATCHTOWER_STACK_NOT_SERVED');
    expect(await refusal({ target: order.source })).toBe('TOWER_REVEAL_PORT_TWO_STACKS_REQUIRED');
    expect(await refusal({ target: 'https://example.com' })).toBe('TOWER_REVEAL_PORT_STACK_INVALID');
    expect(await refusal({ rpcUrl: 'https://example.com' })).toStartWith('TOWER_REVEAL_PORT_FIELDS_INVALID');
    expect(await refusal({ fullHash: '0x12' })).toBe('TOWER_REVEAL_PORT_FULL_HASH_INVALID');
    expect(await refusal({ sourceDeadline: now - CROSS_J_LEG_MARGIN - 60 })).toBe('TOWER_REVEAL_PORT_EXPIRED');
    expect(await refusal({ sourceDeadline: now + MAX_REVEAL_PORT_SECONDS + 3_600 })).toBe('TOWER_REVEAL_PORT_TOO_LONG');
    expect(await refusal({}, startTower({ allowedRpcUrls: [source.rpcUrl] }))).toBe('WATCHTOWER_CHAIN_UNREACHABLE:31338');
    expect(await refusal({}, startTower({ enableLastResortAgent: false }))).toBe('TOWER_REVEAL_PORT_NOT_SERVED');
  });

  // Last here: it moves both chains past the Target deadline.
  test('a user who went offline after the fill is paid for all of it', async () => {
    const { order, reveal } = await makeSwap('offline');
    const [user, hub] = [Wallet.createRandom(), Wallet.createRandom()]
      .map(wallet => ({ wallet, entityId: generateLazyEntityId([wallet.address], 1n).toLowerCase() }))
      .sort((a, b) => a.entityId < b.entityId ? -1 : 1) as [DisputeParty, DisputeParty];
    // The user (LEFT) signed one Pull on each chain and left: 1000 to the hub on Source, 1000 back on Target.
    // The hub is honest: it disputes both Accounts and later closes both.
    const dispute = async (chain: Chain, payer: DisputeParty, amount: bigint, deadline: number) => {
      const { depository, clauseEvaluator, addresses } = chain.adapter;
      await chain.adapter.debugFundReserves(payer.entityId, 1, 1_000n);
      const { fullHash, partialRoot } = order;
      const encodedBatch = await clauseEvaluator.encodeBatch({
        payment: [], swap: [], loans: [],
        pull: [{ deltaIndex: 0, amount: encodeSignedAmount(amount), claimedRatio: 0, deadline, fullHash, partialRoot }],
      });
      const close = await startShortfallDispute(chain.adapter, chain.adapter.chainId, user, hub, 0n, 'e1', 1n, 1n, [{
        transformerAddress: addresses.clauseEvaluator, encodedBatch,
        allowances: [{ deltaIndex: 0, rightAllowance: amount < 0n ? 1_000n : 0n, leftAllowance: amount > 0n ? 1_000n : 0n }],
      }]);
      return { close, balances: () => Promise.all([user, hub].map(party => depository._reserves(party.entityId, 1n))) };
    };
    const onSource = await dispute(source, user, -1_000n, order.sourceDeadline);
    const onTarget = await dispute(target, hub, 1_000n, revealPortDeadline(order));

    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0xffff);
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    // Whoever opened a dispute waits one more response window after the last reveal could arrive.
    for (const { provider } of [source, target]) await provider.send('evm_mine', [revealPortDeadline(order) + 60]);
    await onSource.close();
    await onTarget.close();

    expect(await onSource.balances()).toEqual([0n, 1_000n]);
    expect(await onTarget.balances()).toEqual([1_000n, 0n]);
    for (const { adapter } of [source, target]) expect(await adapter.depository.entityNonces(user.entityId)).toBe(0n);
  }, 30_000);
});

describe('a wallet tells its user that a tower covers a swap', () => {
  test('only while one of its towers holds the order', async () => {
    const swaps = new Map([['swap', (await makeSwap('cover')).order]]);
    const idle = startTower({ enableLastResortAgent: false });
    const serving = startTower();
    const nowhere = `http://127.0.0.1:${await freePort()}`;
    expect(await offerRevealPorts(swaps, [urlOf(idle), nowhere])).toEqual(new Set());
    expect(await offerRevealPorts(swaps, [urlOf(idle), nowhere, urlOf(serving)])).toEqual(new Set(['swap']));
    expect(await offerRevealPorts(swaps, [urlOf(idle)])).toEqual(new Set());
    const gone = urlOf(serving);
    await serving.close();
    expect(await offerRevealPorts(swaps, [gone])).toEqual(new Set(['swap']));
    try {
      setSystemTime(Date.now() + 10 * 60_000 + 1_000);
      expect(await offerRevealPorts(swaps, [gone])).toEqual(new Set());
    } finally {
      setSystemTime();
    }
  });

  test('and offers many swaps a few at a time, because its backups need the same allowance', async () => {
    const swaps = new Map(await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(async name =>
      [name, (await makeSwap(`many-${name}`)).order] as const)));
    const tower = urlOf(startTower());
    expect((await offerRevealPorts(swaps, [tower])).size).toBe(4);
    expect((await offerRevealPorts(swaps, [tower])).size).toBe(6);
  });
});
