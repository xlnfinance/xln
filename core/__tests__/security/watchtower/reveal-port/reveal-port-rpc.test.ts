import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';

import { generateLazyEntityId } from '../../../../entity/factory';
import { CROSS_J_LEG_MARGIN } from '../../../../extensions/cross-j/deadlines';
import { revealPortDeadline, type RevealPortOrder } from '../../../../extensions/cross-j/reveal-port';
import { runWatchtowerSweep } from '../../../../node/watchtower/action';
import { offerRevealPorts } from '../../../../node/watchtower/client';
import { MAX_REVEAL_PORT_SECONDS } from '../../../../node/watchtower/reveal-port';
import { revealWalletOf } from '../../../../node/watchtower/reveal-wallet';
import {
  startStandaloneWatchtowerServer,
  type StandaloneWatchtowerOptions,
  type StandaloneWatchtowerServer,
} from '../../../../node/watchtower/standalone-server';
import { encodeSignedAmount } from '../../../../protocol/crypto/abi-money';
import { buildHashLadderProof, revealHashLadder } from '../../../../protocol/htlc/hash-ladder';
import { ladderHashForPull } from '../../../../protocol/htlc/registry-slot';
import { safeStringify } from '../../../../protocol/serialization';
import { startShortfallDispute, type DisputeParty } from '../../../fixtures/jurisdiction/real-dispute-shortfall';
import {
  chainTime, closeRevealChain, freePort, fund, paidRatio, registerReveal, startRevealChain, until, type RevealChain,
} from '../../../fixtures/jurisdiction/reveal-chains';

/** Real contracts on two real chains. The tower knows a ladder, two stacks and a deadline, and holds nobody's key. */
const root = mkdtempSync(join(tmpdir(), 'xln-reveal-port-'));
const recordPath = join(root, 'jurisdictions.json');
const previousRecordPath = process.env['XLN_JURISDICTIONS_PATH'];
const towerWallet = Wallet.createRandom();
const revealWallet = revealWalletOf(towerWallet).address;
const towers: StandaloneWatchtowerServer[] = [];
let source: RevealChain;
let target: RevealChain;
let towerCount = 0;

const writeRecord = (chains: RevealChain[]): void => writeFileSync(recordPath, safeStringify({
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
    host: '127.0.0.1', port: 0, towerId: 'reveal-port', dbPath: join(root, `tower-${towerCount}`), towerPrivateKey: towerWallet.privateKey,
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
  runWatchtowerSweep(tower.store, { towerPrivateKey: towerWallet.privateKey, allowedRpcUrls, now: () => seconds * 1_000 });

const makeSwap = async (seed: string, from = source, to = target) => {
  const ladder = buildHashLadderProof(`reveal-port:${seed}`);
  const order: RevealPortOrder = {
    fullHash: ladder.fullHash, partialRoot: ladder.partialRoot,
    sourceDeadline: await chainTime(source, target) + 600, source: from.stackId, target: to.stackId,
  };
  return {
    order,
    reveal: (chain: RevealChain, fillRatio: number) => registerReveal(chain, order, revealHashLadder(ladder, fillRatio)),
    paidRatio: () => paidRatio(to, order),
  };
};

/** Another node of the same chain, which does something before it answers. */
const nodeOf = ({ rpcUrl }: RevealChain, beforeAnswer: (request: string) => Promise<unknown>) => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    const body = await request.text();
    await beforeAnswer(body);
    return fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  } });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
};

const paidTransactions = (): Promise<number> => target.provider.getTransactionCount(revealWallet, 'pending');

beforeAll(async () => {
  [source, target] = await Promise.all([startRevealChain(31_337, root), startRevealChain(31_338, root)]);
  process.env['XLN_JURISDICTIONS_PATH'] = recordPath;
}, 60_000);

beforeEach(async () => {
  writeRecord([source, target]);
  await fund(target, revealWallet);
});

afterAll(async () => {
  if (previousRecordPath === undefined) delete process.env['XLN_JURISDICTIONS_PATH'];
  else process.env['XLN_JURISDICTIONS_PATH'] = previousRecordPath;
  await Promise.all(towers.map(tower => tower.close()));
  for (const chain of [source, target]) if (chain) await closeRevealChain(chain);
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
    const before = await paidTransactions();
    expect(await sweepAt(tower, order.sourceDeadline)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    expect(await paidRatio()).toBe(0x1234);
    // The wallet comes back and sends the same order again.
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    expect(await sweepAt(tower, order.sourceDeadline + 60)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await sweepAt(tower, revealPortDeadline(order) + 1)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await paidTransactions()).toBe(before + 1);
  });

  test('a swap that was never revealed costs nothing', async () => {
    const { order, paidRatio } = await makeSwap('silent');
    const tower = startTower();
    await accept(tower, order);
    const before = await paidTransactions();
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await paidRatio()).toBe(0);
    expect(await paidTransactions()).toBe(before);
  });

  test('a lower reveal of a stranger on the second chain does not lower the payout', async () => {
    const { order, reveal, paidRatio } = await makeSwap('stranger');
    const tower = startTower();
    // The Source reveal is older than the order, so no event after it would tell the tower.
    await reveal(source, 0x8000);
    await accept(tower, order);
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
    const before = await paidTransactions();
    await target.provider.send('evm_setAutomine', [false]);
    try {
      expect(await sweepAt(first, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
      await first.close();
      const second = startTower({ dbPath });
      expect(await accept(second, order)).toMatchObject({ ok: true });
      expect(await sweepAt(second, order.sourceDeadline + 30)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(await paidTransactions()).toBe(before + 1);
    } finally {
      await target.provider.send('evm_mine', []);
      await target.provider.send('evm_setAutomine', [true]);
    }
    expect(await paidRatio()).toBe(0x4321);
  });

  test('a block that comes while the tower looks at its transaction does not make it pay again', async () => {
    const { order, reveal, paidRatio } = await makeSwap('late block');
    const node = nodeOf(target, async request =>
      request.includes('eth_getTransactionByHash') && target.provider.send('evm_mine', []));
    const urls = [source.rpcUrl, node.url];
    const tower = startTower({ allowedRpcUrls: urls });
    await accept(tower, order);
    await reveal(source, 0x4321);
    const before = await paidTransactions();
    await target.provider.send('evm_setAutomine', [false]);
    try {
      expect(await sweepAt(tower, order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 1, errors: 0 });
      expect(await paidRatio()).toBe(0);
      expect(await sweepAt(tower, order.sourceDeadline + 30, urls)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    } finally {
      await target.provider.send('evm_setAutomine', [true]);
      await node.stop();
    }
    expect(await paidRatio()).toBe(0x4321);
    expect(await paidTransactions()).toBe(before + 1);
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
    const before = await paidTransactions();
    writeRecord([source]);
    expect(await sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
    expect(await paidRatio()).toBe(0);
    expect(await paidTransactions()).toBe(before);
  });

  test('orders cost their sender nothing, so they never touch the wallet that answers disputes', async () => {
    const swaps = [await makeSwap('first free order'), await makeSwap('second free order')] as const;
    const tower = startTower();
    await fund(target, towerWallet.address, 12_345n);
    for (const { order, reveal } of swaps) {
      expect(await accept(tower, order)).toMatchObject({ ok: true });
      await reveal(source, 0x8000);
    }
    const before = await paidTransactions();
    expect(await sweepAt(tower, swaps[1].order.sourceDeadline + 1)).toEqual({ scanned: 2, submitted: 2, skipped: 0, errors: 0 });
    expect(await paidTransactions()).toBe(before + 2);
    expect(await target.provider.getBalance(towerWallet.address)).toBe(12_345n);
    expect(await target.provider.getTransactionCount(towerWallet.address, 'pending')).toBe(0);
  });

  test('an order is accepted only if the wallet can pay for it and for all that still wait', async () => {
    const [first, second, third] = [await makeSwap('first'), await makeSwap('second'), await makeSwap('third')];
    const tower = startTower();
    const answer = async ({ order }: typeof first) => (await accept(tower, order))['error'] ?? 'covered';
    const unfunded = `TOWER_REVEAL_PORT_UNFUNDED:${target.stackId}`;
    // Two and a half times what one order sets aside.
    await fund(target, revealWallet, BigInt(await target.provider.send('eth_gasPrice', [])) * 500_000n);
    expect([await answer(first), await answer(second), await answer(third)]).toEqual(['covered', 'covered', unfunded]);
    await first.reveal(source, 0x8000);
    expect(await sweepAt(tower, third.order.sourceDeadline + 1)).toEqual({ scanned: 2, submitted: 1, skipped: 1, errors: 0 });
    // The wallet of a user asks again and again. It hears what is true now.
    expect([await answer(first), await answer(second)]).toEqual(['covered', 'covered']);
    await fund(target, revealWallet, 0n);
    expect([await answer(first), await answer(second)]).toEqual(['covered', unfunded]);
  });

  test('the dearest reveal uses less than half of what one order sets aside', async () => {
    const { reveal } = await makeSwap('dearest');
    await reveal(target, 0xfffe);
    expect(Number((await target.provider.getBlock('latest'))!.gasUsed)).toBeLessThan(100_000);
  });

  test('a reveal that a dearer network left behind is outbid, and only one of the two is paid for', async () => {
    const { order, reveal, paidRatio } = await makeSwap('fee rise');
    const { provider } = target;
    const tower = startTower();
    await accept(tower, order);
    await reveal(source, 0x4321);
    const before = await paidTransactions();
    await provider.send('evm_setAutomine', [false]);
    try {
      expect(await sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
      // This node forgets a transaction once it mines a block above its fee. A real one keeps it, so no block comes yet.
      const gasPrice = BigInt(await provider.send('eth_gasPrice', []));
      await provider.send('anvil_setNextBlockBaseFeePerGas', [`0x${(8n * gasPrice).toString(16)}`]);
      expect(await sweepAt(tower, order.sourceDeadline + 30)).toMatchObject({ submitted: 1, errors: 0 });
      expect(await sweepAt(tower, order.sourceDeadline + 60)).toMatchObject({ submitted: 0, skipped: 1, errors: 0 });
      await provider.send('evm_mine', []);
    } finally {
      await provider.send('evm_setAutomine', [true]);
    }
    expect(await paidRatio()).toBe(0x4321);
    expect(await paidTransactions()).toBe(before + 1);
  });

  test('an order that is slow to read does not hold up the others', async () => {
    const [slow, quick] = [await makeSwap('slow'), await makeSwap('quick')];
    let answer = (): void => {};
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const slowRead = ladderHashForPull(slow.order).slice(2);
    const node = nodeOf(source, async request => request.includes(slowRead) && answered);
    try {
      const urls = [node.url, target.rpcUrl];
      const tower = startTower({ allowedRpcUrls: urls });
      for (const { order, reveal } of [slow, quick]) {
        await accept(tower, order);
        await reveal(source, 0x8000);
      }
      const sweep = sweepAt(tower, quick.order.sourceDeadline + 1, urls);
      await until('quick order', async () => await quick.paidRatio() === 0x8000, 5_000);
      expect(await slow.paidRatio()).toBe(0);
      answer();
      expect(await sweep).toEqual({ scanned: 2, submitted: 2, skipped: 0, errors: 0 });
      expect(await slow.paidRatio()).toBe(0x8000);
    } finally {
      answer();
      await node.stop();
    }
  });

  test('a network that answers slowly holds up only its own orders', async () => {
    const slow: Awaited<ReturnType<typeof makeSwap>>[] = [];
    while (slow.length < 20) slow.push(await makeSwap(`slow network ${slow.length}`));
    const otherWay = await makeSwap('other way', target, source);
    let answer = (): void => {};
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const slowReads = slow.map(({ order }) => ladderHashForPull(order).slice(2));
    const node = nodeOf(source, async request => slowReads.some(read => request.includes(read)) && answered);
    try {
      const urls = [node.url, target.rpcUrl];
      const tower = startTower({ allowedRpcUrls: urls });
      await fund(source, revealWallet);
      for (const { order, reveal } of [...slow, otherWay]) {
        expect(await accept(tower, order)).toMatchObject({ ok: true });
        await reveal(order.source === source.stackId ? source : target, 0x8000);
      }
      const sweep = sweepAt(tower, otherWay.order.sourceDeadline + 1, urls);
      await until('other way', async () => await otherWay.paidRatio() === 0x8000, 5_000);
      answer();
      expect(await sweep).toEqual({ scanned: 21, submitted: 21, skipped: 0, errors: 0 });
    } finally {
      answer();
      await node.stop();
    }
  });

  test('an order is refused when this tower could not carry it out', async () => {
    const { order } = await makeSwap('refused');
    const tower = startTower();
    const refusal = async (changed: Record<string, unknown>, by = tower) => (await accept(by, { ...order, ...changed }))['error'];
    const now = Math.floor(Date.now() / 1_000);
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
    const dispute = async (chain: RevealChain, payer: DisputeParty, amount: bigint, deadline: number) => {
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
