import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { join } from 'node:path';
import { Wallet } from 'ethers';

import { generateLazyEntityId } from '../../../../entity/factory';
import { CROSS_J_LEG_MARGIN } from '../../../../extensions/cross-j/deadlines';
import { revealPortDeadline } from '../../../../extensions/cross-j/reveal-port';
import { offerRevealPorts } from '../../../../node/watchtower/client';
import { MAX_REVEAL_PORT_SECONDS } from '../../../../node/watchtower/reveal-port';
import { encodeSignedAmount } from '../../../../protocol/crypto/abi-money';
import { ladderHashForPull } from '../../../../protocol/htlc/registry-slot';
import { startShortfallDispute, type DisputeParty } from '../../../fixtures/jurisdiction/real-dispute-shortfall';
import { freePort, fund, until, type RevealChain } from '../../../fixtures/jurisdiction/reveal-chains';
import { accept, nodeOf, openRevealStand, towerUrl, type RevealStand } from '../../../fixtures/jurisdiction/reveal-tower';

/** The tower knows a ladder, two stacks and a deadline, and holds nobody's key. */
let stand: RevealStand;
let source: RevealChain;
let target: RevealChain;

const paidTransactions = (): Promise<number> => target.provider.getTransactionCount(stand.revealWallet, 'pending');

beforeAll(async () => {
  stand = await openRevealStand([31_337, 31_338]);
  [source, target] = stand.chains as [RevealChain, RevealChain];
}, 60_000);
beforeEach(() => stand.reset());
afterAll(() => stand.close());

describe('a watchtower carries a hash-ladder reveal to the second chain', () => {
  test('a running tower carries a reveal by itself once the Source registry closes', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('schedule');
    const tower = stand.startTower({ sweepIntervalMs: 1_000 });
    expect(await offerRevealPorts(new Map([['swap', order]]), [towerUrl(tower)])).toEqual(new Set(['swap']));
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
    const { order, reveal, paidRatio } = await stand.makeSwap('once');
    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0x1234);
    const before = await paidTransactions();
    expect(await stand.sweepAt(tower, order.sourceDeadline)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    expect(await paidRatio()).toBe(0x1234);
    // The wallet comes back and sends the same order again.
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    expect(await stand.sweepAt(tower, order.sourceDeadline + 60)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await stand.sweepAt(tower, revealPortDeadline(order) + 1)).toMatchObject({ scanned: 0, submitted: 0 });
    expect(await paidTransactions()).toBe(before + 1);
  });

  test('a swap that was never revealed costs nothing', async () => {
    const { order, paidRatio } = await stand.makeSwap('silent');
    const tower = stand.startTower();
    await accept(tower, order);
    const before = await paidTransactions();
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    expect(await paidRatio()).toBe(0);
    expect(await paidTransactions()).toBe(before);
  });

  test('a lower reveal of a stranger on the second chain does not lower the payout', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('stranger');
    const tower = stand.startTower();
    // The Source reveal is older than the order, so no event after it would tell the tower.
    await reveal(source, 0x8000);
    await accept(tower, order);
    await reveal(target, 0x0001);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x8000);
  });

  test('a higher Source reveal that lands after the first port is carried too', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('raise');
    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0x0fff);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
    await reveal(source, 0x2fff);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 30)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x2fff);
  });

  test('a restarted tower waits for the transaction it already sent', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('restart');
    const dbPath = join(stand.root, 'restarted-tower');
    const first = stand.startTower({ dbPath });
    await accept(first, order);
    await reveal(source, 0x4321);
    const before = await paidTransactions();
    await target.provider.send('evm_setAutomine', [false]);
    try {
      expect(await stand.sweepAt(first, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
      await first.close();
      const second = stand.startTower({ dbPath });
      expect(await accept(second, order)).toMatchObject({ ok: true });
      expect(await stand.sweepAt(second, order.sourceDeadline + 30)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
      expect(await paidTransactions()).toBe(before + 1);
    } finally {
      await target.provider.send('evm_mine', []);
      await target.provider.send('evm_setAutomine', [true]);
    }
    expect(await paidRatio()).toBe(0x4321);
  });

  test('a block that comes while the tower looks at its transaction does not make it pay again', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('late block');
    const node = nodeOf(target, async (request, ask) => {
      if (request.includes('eth_getTransactionByHash')) await target.provider.send('evm_mine', []);
      return ask();
    });
    const urls = [source.rpcUrl, node.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    await accept(tower, order);
    await reveal(source, 0x4321);
    const before = await paidTransactions();
    await target.provider.send('evm_setAutomine', [false]);
    try {
      expect(await stand.sweepAt(tower, order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 1, errors: 0 });
      expect(await paidRatio()).toBe(0);
      expect(await stand.sweepAt(tower, order.sourceDeadline + 30, urls)).toEqual({ scanned: 1, submitted: 0, skipped: 1, errors: 0 });
    } finally {
      await target.provider.send('evm_setAutomine', [true]);
      await node.stop();
    }
    expect(await paidRatio()).toBe(0x4321);
    expect(await paidTransactions()).toBe(before + 1);
  });

  test('an endpoint that is dead or serves another chain does not stop it', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('endpoints');
    const urls = [`http://127.0.0.1:${await freePort()}`, target.rpcUrl, source.rpcUrl];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    await reveal(source, 0x0010);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(0x0010);
  });

  test('a contract that left the record of this deployment is never paid for', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('retired');
    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0x7000);
    const before = await paidTransactions();
    stand.writeRecord([source]);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
    expect(await paidRatio()).toBe(0);
    expect(await paidTransactions()).toBe(before);
  });

  test('orders cost their sender nothing, so they never touch the wallet that answers disputes', async () => {
    const swaps = [await stand.makeSwap('first free order'), await stand.makeSwap('second free order')] as const;
    const tower = stand.startTower();
    await fund(target, stand.towerWallet.address, 12_345n);
    for (const { order, reveal } of swaps) {
      expect(await accept(tower, order)).toMatchObject({ ok: true });
      await reveal(source, 0x8000);
    }
    const before = await paidTransactions();
    expect(await stand.sweepAt(tower, swaps[1].order.sourceDeadline + 1)).toEqual({ scanned: 2, submitted: 2, skipped: 0, errors: 0 });
    expect(await paidTransactions()).toBe(before + 2);
    expect(await target.provider.getBalance(stand.towerWallet.address)).toBe(12_345n);
    expect(await target.provider.getTransactionCount(stand.towerWallet.address, 'pending')).toBe(0);
  });

  test('an order is accepted only if the wallet can pay for it and for all accepted before it', async () => {
    const [first, second, third] = [await stand.makeSwap('first'), await stand.makeSwap('second'), await stand.makeSwap('third')];
    const tower = stand.startTower();
    const answer = async ({ order }: typeof first) => (await accept(tower, order))['error'] ?? 'covered';
    const full = `TOWER_REVEAL_PORT_FULL:${target.stackId}`;
    // Two and a half times what one order sets aside.
    await fund(target, stand.revealWallet, BigInt(await target.provider.send('eth_gasPrice', [])) * 600_000n);
    expect([await answer(first), await answer(second), await answer(third)]).toEqual(['covered', 'covered', full]);
    await first.reveal(source, 0x8000);
    for (const seconds of [1, 31]) await stand.sweepAt(tower, second.order.sourceDeadline + seconds);
    // The wallet of a user asks again and again. It hears what is true now: the first is paid, and the second never was revealed.
    await fund(target, stand.revealWallet, 0n);
    expect([await answer(first), await answer(second), await answer(third)]).toEqual(['covered', 'covered', full]);
  });

  test('an order that a poor wallet cannot pay for is an error that the operator sees', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('poor');
    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0x8000);
    await fund(target, stand.revealWallet, 1n);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 0, skipped: 0, errors: 1 });
    await fund(target, stand.revealWallet);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 31)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
    expect(await paidRatio()).toBe(0x8000);
  });

  test('the dearest reveal uses less than what a tower counts for one', async () => {
    const { reveal } = await stand.makeSwap('dearest');
    await reveal(target, 0xfffe);
    expect(Number((await target.provider.getBlock('latest'))!.gasUsed)).toBeLessThan(70_000);
  });

  test('a reveal that a dearer network left behind is outbid, and only one of the two is paid for', async () => {
    const { order, reveal, paidRatio } = await stand.makeSwap('fee rise');
    const { provider } = target;
    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0x4321);
    const before = await paidTransactions();
    await provider.send('evm_setAutomine', [false]);
    try {
      expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ submitted: 1, errors: 0 });
      // This node forgets a transaction once it mines a block above its fee. A real one keeps it, so no block comes yet.
      const gasPrice = BigInt(await provider.send('eth_gasPrice', []));
      await provider.send('anvil_setNextBlockBaseFeePerGas', [`0x${(8n * gasPrice).toString(16)}`]);
      expect(await stand.sweepAt(tower, order.sourceDeadline + 30)).toMatchObject({ submitted: 1, errors: 0 });
      expect(await stand.sweepAt(tower, order.sourceDeadline + 60)).toMatchObject({ submitted: 0, skipped: 1, errors: 0 });
      await provider.send('evm_mine', []);
    } finally {
      await provider.send('evm_setAutomine', [true]);
    }
    expect(await paidRatio()).toBe(0x4321);
    expect(await paidTransactions()).toBe(before + 1);
  });

  test('an order that is slow to read does not hold up the others', async () => {
    const [slow, quick] = [await stand.makeSwap('slow'), await stand.makeSwap('quick')];
    const slowRead = ladderHashForPull(slow.order).slice(2);
    let isSlow = true;
    const node = nodeOf(source, (request, ask) => isSlow && request.includes(slowRead) ? new Promise(() => {}) : ask());
    try {
      const urls = [node.url, target.rpcUrl];
      const tower = stand.startTower({ allowedRpcUrls: urls });
      for (const { order, reveal } of [slow, quick]) {
        await accept(tower, order);
        await reveal(source, 0x8000);
      }
      const at = quick.order.sourceDeadline;
      expect(await stand.sweepAt(tower, at + 1, urls, 500)).toEqual({ scanned: 2, submitted: 1, skipped: 0, errors: 1 });
      expect([await slow.paidRatio(), await quick.paidRatio()]).toEqual([0, 0x8000]);
      isSlow = false;
      expect(await stand.sweepAt(tower, at + 31, urls, 500)).toEqual({ scanned: 2, submitted: 1, skipped: 1, errors: 0 });
      expect(await slow.paidRatio()).toBe(0x8000);
    } finally {
      await node.stop();
    }
  });

  test('an order for a contract that is not served any more does not hold up the others on its chain', async () => {
    const { addresses, chainId } = target.adapter;
    const oldDepository = `0x${'ab'.repeat(20)}`;
    const { order, reveal, paidRatio } = await stand.makeSwap('after a new deployment');
    const tower = stand.startTower();
    stand.writeRecord([source, { rpcUrl: target.rpcUrl, adapter: { chainId, addresses: { ...addresses, depository: oldDepository } } }]);
    const old = { ...(await stand.makeSwap('before it')).order, target: `stack:${chainId}:${oldDepository}` };
    expect(await accept(tower, old)).toMatchObject({ ok: true });
    stand.writeRecord(stand.chains);
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    await reveal(source, 0x8000);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toMatchObject({ scanned: 2, submitted: 1 });
    expect(await paidRatio()).toBe(0x8000);
  });

  test('an order is refused when this tower could not carry it out', async () => {
    const { order } = await stand.makeSwap('refused');
    const tower = stand.startTower();
    const refusal = async (changed: Record<string, unknown>, by = tower) => (await accept(by, { ...order, ...changed }))['error'];
    const now = Math.floor(Date.now() / 1_000);
    expect(await refusal({ target: `stack:31338:0x${'ab'.repeat(20)}` })).toStartWith('WATCHTOWER_STACK_NOT_SERVED');
    expect(await refusal({ target: order.source })).toBe('TOWER_REVEAL_PORT_TWO_STACKS_REQUIRED');
    expect(await refusal({ target: 'https://example.com' })).toBe('TOWER_REVEAL_PORT_STACK_INVALID');
    expect(await refusal({ rpcUrl: 'https://example.com' })).toStartWith('TOWER_REVEAL_PORT_FIELDS_INVALID');
    expect(await refusal({ fullHash: '0x12' })).toBe('TOWER_REVEAL_PORT_FULL_HASH_INVALID');
    expect(await refusal({ sourceDeadline: now - CROSS_J_LEG_MARGIN - 60 })).toBe('TOWER_REVEAL_PORT_EXPIRED');
    expect(await refusal({ sourceDeadline: now + MAX_REVEAL_PORT_SECONDS + 3_600 })).toBe('TOWER_REVEAL_PORT_TOO_LONG');
    expect(await refusal({}, stand.startTower({ allowedRpcUrls: [source.rpcUrl] }))).toBe('WATCHTOWER_CHAIN_UNREACHABLE:31338');
    expect(await refusal({}, stand.startTower({ enableLastResortAgent: false }))).toBe('TOWER_REVEAL_PORT_NOT_SERVED');
  });

  // Last here: it moves both chains past the Target deadline.
  test('a user who went offline after the fill is paid for all of it', async () => {
    const { order, reveal } = await stand.makeSwap('offline');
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

    const tower = stand.startTower();
    await accept(tower, order);
    await reveal(source, 0xffff);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1)).toEqual({ scanned: 1, submitted: 1, skipped: 0, errors: 0 });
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
    const swaps = new Map([['swap', (await stand.makeSwap('cover')).order]]);
    const idle = stand.startTower({ enableLastResortAgent: false });
    const serving = stand.startTower();
    const nowhere = `http://127.0.0.1:${await freePort()}`;
    expect(await offerRevealPorts(swaps, [towerUrl(idle), nowhere])).toEqual(new Set());
    expect(await offerRevealPorts(swaps, [towerUrl(idle), nowhere, towerUrl(serving)])).toEqual(new Set(['swap']));
    expect(await offerRevealPorts(swaps, [towerUrl(idle)])).toEqual(new Set());
    const gone = towerUrl(serving);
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
      [name, (await stand.makeSwap(`many-${name}`)).order] as const)));
    const tower = towerUrl(stand.startTower());
    expect((await offerRevealPorts(swaps, [tower])).size).toBe(4);
    expect((await offerRevealPorts(swaps, [tower])).size).toBe(6);
  });
});
