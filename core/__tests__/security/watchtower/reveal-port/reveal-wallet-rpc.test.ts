import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Transaction } from 'ethers';

import { revealPortDeadline } from '../../../../extensions/cross-j/reveal-port';
import { fund, type RevealChain } from '../../../fixtures/jurisdiction/reveal-chains';
import { accept, nodeOf, openRevealStand, type RevealStand } from '../../../fixtures/jurisdiction/reveal-tower';

/**
 * A user heard "covered" and left, and the hub took the whole order on Source. Whatever happens to prices, to other
 * orders or to the tower's own transactions, the user is paid on Target or was never told so.
 */
type Swap = Awaited<ReturnType<RevealStand['makeSwap']>>;
let stand: RevealStand;
let source: RevealChain;
let target: RevealChain;
let other: RevealChain;

/** The ratio whose proof is the longest, so its reveal is the dearest one. */
const FILLED = 0xfffe;
const GWEI = 10n ** 9n;
/** What one order sets aside: the dearest reveal at three times the present price. */
const ORDER_GAS = 240_000n;
const hex = (value: bigint | number): string => `0x${value.toString(16)}`;
const gasPrice = async (): Promise<bigint> => BigInt(await target.provider.send('eth_gasPrice', []));

/** Money for ten orders. */
const fundTen = async (): Promise<void> => {
  await fund(target, stand.revealWallet, await gasPrice() * ORDER_GAS * 10n + GWEI);
};

const makeSwaps = async (count: number, name: string, closesIn = 600): Promise<Swap[]> => {
  const swaps: Swap[] = [];
  while (swaps.length < count) swaps.push(await stand.makeSwap(`${name} ${swaps.length}`, { closesIn }));
  return swaps;
};

/** No block comes by itself while `run` works. Then the network is quiet and cheap again. */
const withoutBlocks = async (run: () => Promise<void>): Promise<void> => {
  const { provider } = target;
  await provider.send('evm_setAutomine', [false]);
  try {
    await run();
  } finally {
    await provider.send('evm_setBlockGasLimit', [hex(60_000_000)]);
    await provider.send('anvil_dropAllTransactions', []);
    await provider.send('anvil_setNextBlockBaseFeePerGas', [hex(GWEI)]);
    await provider.send('evm_mine', []);
    await provider.send('evm_setAutomine', [true]);
  }
};

const broadcastIn = (request: string): Transaction | null => {
  const { method, params } = JSON.parse(request);
  return method === 'eth_sendRawTransaction' ? Transaction.from(params[0]) : null;
};

/**
 * What usual nodes ask for and this one does not: the sender can pay for all its pending transactions at their highest
 * price, and a replacement offers ten percent more.
 */
const strictNode = () => {
  const pool = new Map<number, Transaction>();
  const refuse = (reason: string): Response => new Response(reason, { status: 500 });
  return nodeOf(target, async (request, ask) => {
    const next = broadcastIn(request);
    if (!next) return ask();
    const mined = await target.provider.getTransactionCount(next.from!, 'latest');
    const old = next.nonce >= mined ? pool.get(next.nonce) : undefined;
    const isTooCheap = (['maxFeePerGas', 'maxPriorityFeePerGas'] as const).some(fee => old && next[fee]! * 10n < old[fee]! * 11n);
    if (isTooCheap) return refuse('replacement transaction underpriced');
    const pending = [...new Map(pool).set(next.nonce, next).values()].filter(({ nonce }) => nonce >= mined);
    const locked = pending.reduce((sum, { gasLimit, maxFeePerGas }) => sum + gasLimit * maxFeePerGas!, 0n);
    if (locked > await target.provider.getBalance(next.from!)) return refuse('insufficient funds');
    pool.set(next.nonce, next);
    return ask();
  });
};

const roomyBlock = async (): Promise<void> => {
  await target.provider.send('evm_setBlockGasLimit', [hex(60_000_000)]);
  await target.provider.send('evm_mine', []);
};

/**
 * The base fee rises in a block that is full: it holds the reveal of `carried`, which a stranger pays for, and has no
 * room for the tower. So the node keeps the tower's transactions, as every node does.
 */
const fullBlockAt = async (baseFee: bigint, carried: Swap): Promise<void> => {
  const { provider } = target;
  await provider.send('evm_setBlockGasLimit', [hex(125_000)]);
  await carried.send(target, FILLED, { gasLimit: 110_000, maxPriorityFeePerGas: 500n * GWEI, maxFeePerGas: 9_000n * GWEI });
  await provider.send('anvil_setNextBlockBaseFeePerGas', [hex(baseFee)]);
  await provider.send('evm_mine', []);
};

beforeAll(async () => {
  stand = await openRevealStand([31_337, 31_338, 31_339]);
  [source, target, other] = stand.chains as [RevealChain, RevealChain, RevealChain];
}, 60_000);
beforeEach(() => stand.reset());
afterAll(() => stand.close());

describe('a reveal that the price left behind does not hold up the next user', () => {
  type Case = {
    stuck: Swap; user: Swap; carried: Swap; sentAt?: number;
    urls?: string[]; sent?: Record<string, number>; afterwards?: () => unknown;
  };
  /**
   * A tower with plenty of money sends the reveal of `stuck`, the network gets eight times dearer, and later the hour of
   * `user` comes. One block takes whatever the tower has sent until then.
   */
  const feeRise = ({ stuck, user, carried, sentAt, urls, sent = { submitted: 1, errors: 0 }, afterwards }: Case) => withoutBlocks(async () => {
    await fund(target, stand.revealWallet, 100n * 10n ** 18n);
    const tower = stand.startTower(urls ? { allowedRpcUrls: urls } : {});
    for (const { order } of [stuck, user]) expect(await accept(tower, order)).toMatchObject({ ok: true });
    for (const { order, reveal } of [stuck, user]) await reveal(order.source === source.stackId ? source : other, FILLED);
    expect(await stand.sweepAt(tower, sentAt ?? stuck.order.sourceDeadline + 1, urls)).toMatchObject(sent);
    await afterwards?.();
    await fullBlockAt(8n * await gasPrice(), carried);
    for (const seconds of [1, 31]) await stand.sweepAt(tower, user.order.sourceDeadline + seconds, urls);
    await roomyBlock();
    expect([await user.takenRatio(), await user.paidRatio()]).toEqual([FILLED, FILLED]);
  });

  test('when it is still needed itself', async () => {
    const [stuck, user, carried] = [
      await stand.makeSwap('needed'), await stand.makeSwap('behind the needed one', { closesIn: 1_800 }), await stand.makeSwap('stranger 0'),
    ];
    await feeRise({ stuck, user, carried });
  }, 30_000);

  test('when somebody else has carried it', async () => {
    const [stuck, user] = [await stand.makeSwap('carried'), await stand.makeSwap('behind it', { closesIn: 1_800 })];
    await feeRise({ stuck, user, carried: stuck });
  }, 30_000);

  test('when its hour is over', async () => {
    const [stuck, user, carried] = [
      await stand.makeSwap('over'), await stand.makeSwap('behind the hour', { closesIn: 4_250 }), await stand.makeSwap('stranger 1'),
    ];
    await feeRise({ stuck, user, carried, sentAt: revealPortDeadline(stuck.order) - 10 });
  }, 30_000);

  test('when its Source network does not answer any more', async () => {
    const [stuck, user, carried] = [
      await stand.makeSwap('silent'), await stand.makeSwap('from elsewhere', { closesIn: 1_800, from: other }), await stand.makeSwap('stranger 2'),
    ];
    const node = nodeOf(source, (_, ask) => ask());
    await feeRise({ stuck, user, carried, urls: [node.url, target.rpcUrl, other.rpcUrl], afterwards: () => node.stop() });
  }, 30_000);

  test('when the node took it and the answer was lost', async () => {
    const [stuck, user, carried] = [
      await stand.makeSwap('lost answer'), await stand.makeSwap('behind the answer', { closesIn: 1_800 }), await stand.makeSwap('stranger 3'),
    ];
    let isLosing = true;
    const node = nodeOf(target, async (request, ask) => {
      const answer = await ask();
      return isLosing && request.includes('eth_sendRawTransaction') ? new Response('', { status: 502 }) : answer;
    });
    try {
      await feeRise({
        stuck, user, carried, urls: [source.rpcUrl, node.url, other.rpcUrl], sent: { submitted: 0, errors: 1 },
        afterwards: () => { isLosing = false; },
      });
    } finally {
      await node.stop();
    }
  }, 30_000);
});

test('a reveal that still pays is not pushed out by the next user', () => withoutBlocks(async () => {
  // Tips stay where they are, and only the base fee moves.
  const steady = nodeOf(target, async (request, ask) => {
    const { method, id } = JSON.parse(request);
    if (method !== 'eth_gasPrice') return ask();
    const { baseFeePerGas } = await target.provider.send('eth_getBlockByNumber', ['latest', false]);
    return Response.json({ jsonrpc: '2.0', id, result: hex(BigInt(baseFeePerGas) + GWEI) });
  });
  const second = nodeOf(other, (_, ask) => ask());
  try {
    const urls = [source.rpcUrl, steady.url, second.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    const [left, paying, next] = [
      await stand.makeSwap('left behind'), await stand.makeSwap('paying', { closesIn: 660, from: other }), await stand.makeSwap('next', { closesIn: 720 }),
    ];
    for (const { order, reveal } of [left, paying, next]) {
      expect(await accept(tower, order)).toMatchObject({ ok: true });
      await reveal(order.source === source.stackId ? source : other, FILLED);
    }
    const sweep = ({ order }: Swap) => stand.sweepAt(tower, order.sourceDeadline + 1, urls);
    expect(await sweep(left)).toMatchObject({ submitted: 1, errors: 0 });
    await fullBlockAt(5n * GWEI / 2n, await stand.makeSwap('stranger 5'));
    expect(await sweep(paying)).toMatchObject({ submitted: 1, errors: 0 });
    await fullBlockAt(5n * GWEI, await stand.makeSwap('stranger 6'));
    // The Source of the one that pays falls silent, so its reveal could not be sent again.
    await second.stop();
    expect(await sweep(next)).toMatchObject({ submitted: 1, errors: 1 });
    await roomyBlock();
    expect(await Promise.all([left, paying].map(({ paidRatio }) => paidRatio()))).toEqual([FILLED, FILLED]);
  } finally {
    await Promise.all([steady.stop(), second.stop()]);
  }
}), 30_000);

test('a small rise is answered with the ten percent that nodes ask for', () => withoutBlocks(async () => {
  const node = strictNode();
  try {
    const urls = [source.rpcUrl, node.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    const { order, reveal, paidRatio } = await stand.makeSwap('small rise');
    await accept(tower, order);
    await reveal(source, FILLED);
    const sweep = (seconds: number) => stand.sweepAt(tower, order.sourceDeadline + seconds, urls);
    const nextBaseFeeIs = (baseFee: bigint) => target.provider.send('anvil_setNextBlockBaseFeePerGas', [hex(baseFee)]);
    await nextBaseFeeIs(GWEI);
    const before = await gasPrice();
    expect(await sweep(1)).toMatchObject({ submitted: 1, errors: 0 });
    await nextBaseFeeIs(GWEI + before / 20n);
    expect(await gasPrice()).toBe(before + before / 20n);
    expect(await sweep(31)).toMatchObject({ submitted: 1, errors: 0 });
    await roomyBlock();
    expect(await paidRatio()).toBe(FILLED);
  } finally {
    await node.stop();
  }
}), 30_000);

test('a reveal that never reached the node is sent again', async () => {
  const { order, reveal, paidRatio } = await stand.makeSwap('refused');
  let isRefusing = true;
  const node = nodeOf(target, (request, ask) => isRefusing && request.includes('eth_sendRawTransaction')
    ? Promise.resolve(new Response('', { status: 503 })) : ask());
  try {
    const urls = [source.rpcUrl, node.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    await accept(tower, order);
    await reveal(source, FILLED);
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 0, errors: 1 });
    isRefusing = false;
    expect(await stand.sweepAt(tower, order.sourceDeadline + 31, urls)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(FILLED);
  } finally {
    await node.stop();
  }
});

test('a carried reveal that the chain forgets is carried again', async () => {
  const { order, reveal, paidRatio } = await stand.makeSwap('forgotten');
  const tower = stand.startTower();
  await accept(tower, order);
  await reveal(source, FILLED);
  const before = await target.provider.send('evm_snapshot', []);
  for (const seconds of [1, 31]) await stand.sweepAt(tower, order.sourceDeadline + seconds);
  expect(await paidRatio()).toBe(FILLED);
  await target.provider.send('evm_revert', [before]);
  expect(await paidRatio()).toBe(0);
  for (const seconds of [61, 91]) await stand.sweepAt(tower, order.sourceDeadline + seconds);
  expect(await paidRatio()).toBe(FILLED);
});

describe('the money of a covered user', () => {
  /** Every block with one reveal is exactly half full, so the base fee stays where it is put, as on a busy network. */
  const baseFeeIs = async (baseFee: bigint, seed: string): Promise<void> => {
    await target.provider.send('evm_setBlockGasLimit', [hex(133_000)]);
    await target.provider.send('anvil_setNextBlockBaseFeePerGas', [hex(baseFee)]);
    const stranger = await stand.makeSwap(`base fee ${seed}`);
    await stranger.reveal(target, FILLED, { gasLimit: 110_000, maxPriorityFeePerGas: GWEI / 100n, maxFeePerGas: 2n * baseFee });
  };
  /** A quiet network has almost no base fee, so the tip of one stranger makes the price. */
  const tipIs = async (tip: bigint, seed: string): Promise<void> => {
    await target.provider.send('anvil_setNextBlockBaseFeePerGas', [hex(7)]);
    const stranger = await stand.makeSwap(`tip ${seed}`);
    await stranger.reveal(target, FILLED, { gasLimit: 110_000, maxPriorityFeePerGas: tip, maxFeePerGas: tip + 1_000n });
  };

  test.each([
    ['a base fee that makes the network 4 times dearer', baseFeeIs, GWEI, 7n * GWEI],
    ['tips that make the network 25 times dearer', tipIs, GWEI, 25n * GWEI],
  ] as const)('is not spent on later orders of a hub that close earlier, after %s', async (name, priceIs, cheap, dear) => {
    try {
      await priceIs(cheap, `${name} before`);
      await fundTen();
      const tower = stand.startTower();
      const user = await stand.makeSwap(`user, ${name}`, { closesIn: 1_200 });
      const free = await makeSwaps(9, `free, ${name}`);
      for (const { order, reveal } of [user, ...free]) {
        expect(await accept(tower, order)).toMatchObject({ ok: true });
        await reveal(source, FILLED);
      }
      await priceIs(dear, `${name} after`);
      for (let seconds = -570; seconds <= 60; seconds += 30) await stand.sweepAt(tower, user.order.sourceDeadline + seconds);
      expect([await user.takenRatio(), await user.paidRatio()]).toEqual([FILLED, FILLED]);
    } finally {
      await target.provider.send('evm_setBlockGasLimit', [hex(60_000_000)]);
    }
  }, 30_000);

  test('is enough for everybody if only the tips of a stranger make the network dear', async () => {
    await tipIs(GWEI, 'before the stranger');
    await fundTen();
    const tower = stand.startTower();
    const ten = await makeSwaps(10, 'tips of a stranger');
    for (const { order, reveal } of ten) {
      expect(await accept(tower, order)).toMatchObject({ ok: true });
      await reveal(source, FILLED);
    }
    for (let seconds = 1; seconds <= 331; seconds += 30) {
      await tipIs(50n * GWEI, `of ${seconds} s`);
      await stand.sweepAt(tower, ten[9]!.order.sourceDeadline + seconds);
    }
    expect(await Promise.all(ten.map(({ paidRatio }) => paidRatio()))).toEqual(ten.map(() => FILLED));
  }, 30_000);

  test('is enough for the first one on a network that takes nothing without a tip', async () => {
    await tipIs(GWEI, 'before the minimum');
    await fundTen();
    const node = nodeOf(target, (request, ask) => {
      const sent = broadcastIn(request);
      const isRefused = sent && sent.maxPriorityFeePerGas! < 20n * GWEI;
      return isRefused ? Promise.resolve(new Response('transaction underpriced', { status: 500 })) : ask();
    });
    try {
      const urls = [source.rpcUrl, node.url];
      const tower = stand.startTower({ allowedRpcUrls: urls });
      const ten = await makeSwaps(10, 'tipped');
      for (const { order, reveal } of ten) {
        expect(await accept(tower, order)).toMatchObject({ ok: true });
        await reveal(source, FILLED);
      }
      await tipIs(25n * GWEI, 'the minimum');
      for (const seconds of [1, 31]) await stand.sweepAt(tower, ten[9]!.order.sourceDeadline + seconds, urls);
      expect(await ten[0]!.paidRatio()).toBe(FILLED);
    } finally {
      await node.stop();
    }
  }, 30_000);

  test('is not promised to anybody else until the reveal is seen on Target', () => withoutBlocks(async () => {
    await fundTen();
    const tower = stand.startTower();
    const [next] = await makeSwaps(1, 'eleventh', 3_000);
    const answer = async (): Promise<unknown> => (await accept(tower, next!.order))['error'] ?? 'covered';
    const full = `TOWER_REVEAL_PORT_FULL:${target.stackId}`;
    const ten = await makeSwaps(10, 'one of ten');
    for (const { order, reveal } of ten) {
      expect(await accept(tower, order)).toMatchObject({ ok: true });
      await reveal(source, FILLED);
    }
    expect(await answer()).toBe(full);
    const sweep = (seconds: number) => stand.sweepAt(tower, ten[9]!.order.sourceDeadline + seconds);
    expect((await sweep(1)).submitted).toBeGreaterThan(0);
    expect(await answer()).toBe(full);
    await roomyBlock();
    expect(await answer()).toBe(full);
    await sweep(31);
    expect(await answer()).toBe('covered');
    for (let seconds = 61; seconds <= 301; seconds += 30) {
      await roomyBlock();
      await sweep(seconds);
    }
    expect(await Promise.all(ten.map(({ paidRatio }) => paidRatio()))).toEqual(ten.map(() => FILLED));
  }), 30_000);

  test('is not locked by reveals that are stuck at an old price', () => withoutBlocks(async () => {
    const node = strictNode();
    try {
      await fundTen();
      const urls = [source.rpcUrl, node.url];
      const tower = stand.startTower({ allowedRpcUrls: urls });
      const ten = await makeSwaps(10, 'stuck');
      const [stranger] = await makeSwaps(1, 'stranger 4');
      for (const { order, reveal } of ten) {
        expect(await accept(tower, order)).toMatchObject({ ok: true });
        await reveal(source, FILLED);
      }
      const sweep = (seconds: number) => stand.sweepAt(tower, ten[9]!.order.sourceDeadline + seconds, urls);
      expect((await sweep(1)).submitted).toBeGreaterThan(1);
      await fullBlockAt(20n * await gasPrice(), stranger!);
      await sweep(31);
      await roomyBlock();
      expect(await ten[0]!.paidRatio()).toBe(FILLED);
    } finally {
      await node.stop();
    }
  }), 30_000);

  test('goes to the first accepted first, however slowly their Source answers', () => withoutBlocks(async () => {
    const node = nodeOf(other, async (_, ask) => {
      await Bun.sleep(100);
      return ask();
    });
    try {
      await fundTen();
      const urls = [source.rpcUrl, target.rpcUrl, node.url];
      const tower = stand.startTower({ allowedRpcUrls: urls });
      const first = [await stand.makeSwap('slow 0', { from: other }), await stand.makeSwap('slow 1', { from: other })];
      const all = [...first, ...await makeSwaps(8, 'quick')];
      for (const { order, reveal } of all) {
        expect(await accept(tower, order)).toMatchObject({ ok: true });
        await reveal(order.source === source.stackId ? source : other, FILLED);
      }
      expect(await stand.sweepAt(tower, all[9]!.order.sourceDeadline + 1, urls)).toMatchObject({ submitted: 2, errors: 0 });
      await roomyBlock();
      expect(await Promise.all(all.map(({ paidRatio }) => paidRatio()))).toEqual([FILLED, FILLED, 0, 0, 0, 0, 0, 0, 0, 0]);
    } finally {
      await node.stop();
    }
  }), 30_000);
});

test('a network that never answers holds up only its own orders', async () => {
  const silent: Swap[] = [];
  while (silent.length < 8) silent.push(await stand.makeSwap(`never answered ${silent.length}`, { from: other }));
  const others = [await stand.makeSwap('the same Target'), await stand.makeSwap('the other way', { from: target, to: source })];
  const node = nodeOf(other, (request, ask) => request.includes('eth_call') ? new Promise(() => {}) : ask());
  try {
    const urls = [source.rpcUrl, target.rpcUrl, node.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    for (const { order } of [...silent, ...others]) expect(await accept(tower, order)).toMatchObject({ ok: true });
    await others[0]!.reveal(source, FILLED);
    await others[1]!.reveal(target, FILLED);
    expect(await stand.sweepAt(tower, others[1]!.order.sourceDeadline + 1, urls, 500)).toMatchObject({ scanned: 10, submitted: 2 });
    expect(await Promise.all(others.map(({ paidRatio }) => paidRatio()))).toEqual([FILLED, FILLED]);
  } finally {
    await node.stop();
  }
});

test('a Target network whose wallet takes long to open still gets its reveals', async () => {
  const node = nodeOf(target, async (_, ask) => {
    await Bun.sleep(300);
    return ask();
  });
  try {
    const urls = [source.rpcUrl, node.url];
    const tower = stand.startTower({ allowedRpcUrls: urls });
    const { order, reveal, paidRatio } = await stand.makeSwap('slow Target');
    await accept(tower, order);
    await reveal(source, FILLED);
    // Three answers in a row open the wallet, longer than the 800 ms that the tower gives to all its reading.
    expect(await stand.sweepAt(tower, order.sourceDeadline + 1, urls, 800)).toMatchObject({ submitted: 1, errors: 0 });
    expect(await paidRatio()).toBe(FILLED);
  } finally {
    await node.stop();
  }
});

test('a Target network that is down holds up only its own orders', async () => {
  const node = nodeOf(other, (_, ask) => ask());
  const urls = [source.rpcUrl, target.rpcUrl, node.url];
  const tower = stand.startTower({ allowedRpcUrls: urls });
  const [down, user] = [await stand.makeSwap('to a dead network', { to: other }), await stand.makeSwap('to a living one')];
  for (const { order, reveal } of [down, user]) {
    expect(await accept(tower, order)).toMatchObject({ ok: true });
    await reveal(source, FILLED);
  }
  await node.stop();
  expect(await stand.sweepAt(tower, user.order.sourceDeadline + 1, urls)).toEqual({ scanned: 2, submitted: 1, skipped: 0, errors: 1 });
  expect(await user.paidRatio()).toBe(FILLED);
});

test('no more than sixteen reveals are on their way, and the next ones follow when these are mined', () => withoutBlocks(async () => {
  const tower = stand.startTower();
  const twenty = await makeSwaps(20, 'one of twenty');
  for (const { order, reveal } of twenty) {
    await accept(tower, order);
    await reveal(source, FILLED);
  }
  const sweep = (seconds: number) => stand.sweepAt(tower, twenty[19]!.order.sourceDeadline + seconds);
  expect(await sweep(1)).toEqual({ scanned: 20, submitted: 16, skipped: 4, errors: 0 });
  expect(await sweep(31)).toEqual({ scanned: 20, submitted: 0, skipped: 20, errors: 0 });
  await roomyBlock();
  expect(await sweep(61)).toEqual({ scanned: 20, submitted: 4, skipped: 16, errors: 0 });
  await roomyBlock();
  expect(await Promise.all(twenty.map(({ paidRatio }) => paidRatio()))).toEqual(twenty.map(() => FILLED));
}), 30_000);
