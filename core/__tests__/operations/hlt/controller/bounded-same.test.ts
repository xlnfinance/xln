import { expect, test } from 'bun:test';
import { computeFrameHash, MAX_ACCOUNT_FRAME_TXS } from '../../../../account/consensus/frame/hash';
import { MAX_SWAP_FILL_RATIO } from '../../../../books/swap/swap-execution';
import { LIMITS } from '../../../../config/constants';
import type { RuntimeInput } from '../../../../runtime/types';
import type { AccountFrame, AccountTx } from '../../../../types/account';
import { buildHltPlan } from '../../../../scripts/operations/hlt/economy';
import { readBoundedSamePlan, readOfferBatchMs, verifyBoundedSameComplete } from '../../../../scripts/operations/hlt/lanes/bounded-same';
import { HostBatchSockets, serveHostControl } from '../../../../scripts/operations/hlt/lanes/host-batch';
import type { LaneRuntime } from '../../../../scripts/operations/hlt/lanes/lane-runtimes';
import { serializeTaggedJson } from '../../../../protocol/serialization';
import { BoundedSameWindow, createBoundedSameProfile } from '../../../../scripts/operations/hlt/lanes/bounded-same-window';
import {
  buildIndependentMakerTakerPlan, requiredReceiveCreditForOffers,
} from '../../../../scripts/operations/hlt/workload/worker-same-plan';
import { HLT_FAUCET_AMOUNT } from '../../../../scripts/operations/hlt/lanes/worker-lanes';

const trader = '0x' + '11'.repeat(32);
const hub = '0x' + '22'.repeat(32);
const signerId = '0x' + '33'.repeat(20);
const cap = LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS;
const orders = buildIndependentMakerTakerPlan(hub, 'test', 200, 1, 10_000_000n, 25_000_000n, 25_000_000n);
const offers = orders.makerPlans.flatMap(plan => plan.offers).map(tx => {
  if (tx.type !== 'placeSwapOffer') throw new Error('HLT_BOUNDED_TEST_OFFER');
  return tx;
});
const ids = offers.map(tx => tx.data.offerId);
function input(index: number): RuntimeInput {
  const tx = offers[index];
  if (!tx) throw new Error('HLT_BOUNDED_TEST_INDEX');
  return { runtimeTxs: [], entityInputs: [{ entityId: trader, signerId, entityTxs: [tx] }] };
}

function frame(height: number, prevFrameHash: string, accountTxs: AccountTx[]): AccountFrame {
  const value = {
    height, timestamp: height, jHeight: 0, accountTxs, prevFrameHash,
    accountStateRoot: '0x' + '44'.repeat(32), stateHash: '',
  };
  value.stateHash = computeFrameHash(value);
  return value;
}
const start = frame(4, '0x' + '55'.repeat(32), []);
function placement(parent: AccountFrame, first: number, count: number) {
  const rows = offers.slice(first, first + count).map(({ data }) => {
    const { counterpartyEntityId, ...terms } = data;
    if (counterpartyEntityId !== hub) throw new Error('HLT_BOUNDED_TEST_HUB');
    return { type: 'swap_offer' as const, data: terms };
  });
  return frame(parent.height + 1, parent.stateHash, rows);
}
function fill(index: number): Extract<AccountTx, { type: 'swap_resolve' }> {
  const data = offers[index]?.data;
  if (!data) throw new Error('HLT_BOUNDED_TEST_FILL');
  return {
    type: 'swap_resolve',
    data: {
      offerId: data.offerId, fillRatio: MAX_SWAP_FILL_RATIO, fillNumerator: 1n, fillDenominator: 1n,
      executionGiveAmount: data.giveAmount, executionWantAmount: data.wantAmount, cancelRemainder: true,
      restingGiveTokenId: data.giveTokenId, restingWantTokenId: data.wantTokenId,
    },
  };
}

function ack(head: AccountFrame) {
  return {
    height: head.height, counterpartyEntityId: hub,
    response: {
      fromEntityId: trader, toEntityId: hub,
      ack: { frameHanko: 'signed-in-published-envelope', frameHash: head.stateHash, height: head.height },
    },
  };
}

function config(users: number, rate: number, seconds = 20, baseTokenId = 2, quoteTokenId = 1) {
  const plan = buildHltPlan({
    users, ratePerUserPerSecond: rate, durationSeconds: seconds,
    mix: { swap: 1, payment: 0 }, baseTokenId, quoteTokenId, hubLabels: ['H1'], marketMakerLabels: ['MM'],
  });
  return {
    mode: 'same', plan, swaps: plan.swapLanes, lanes: plan.swapLanes, rounds: plan.rounds, cadenceMs: plan.cadenceMs,
  };
}

test('wallet offer batching is explicit, bounded and separate from the minimum frame interval', () => {
  const config = { XLN_HLT_BOUNDED_SAME: '1', XLN_HLT_OFFER_BATCH_MS: '600' };
  expect(readOfferBatchMs({})).toBe(0);
  expect(readOfferBatchMs({ XLN_HLT_OFFER_BATCH_MS: '0' })).toBe(0);
  expect(readOfferBatchMs(config)).toBe(600);
  for (const raw of ['', '-1', '1001', '1.5', 'NaN', '0x10']) {
    expect(() => readOfferBatchMs({ ...config, XLN_HLT_OFFER_BATCH_MS: raw })).toThrow('INVALID');
  }
  expect(() => readOfferBatchMs({ ...config, XLN_HLT_LANE_MIN_FRAME_DELAY_MS: '10' })).toThrow('REQUIRES');
  expect(() => readOfferBatchMs({ ...config, XLN_HLT_BOUNDED_SAME: '0' })).toThrow('REQUIRES');
});

test('short Rust probes retain bounded admission and cannot enter an authority run', () => {
  expect(readOfferBatchMs({ XLN_HLT_BOUNDED_SAME: 'probe', XLN_HLT_OFFER_BATCH_MS: '450' })).toBe(450);
  for (const seconds of [2, 4]) {
    const args = config(1_200, 10, seconds);
    expect(readBoundedSamePlan('probe', 'rust', args, {})).toEqual({ users: 1_200, rounds: seconds * 10, probe: true });
    expect(() => readBoundedSamePlan('1', 'rust', args, {})).toThrow('PLAN_INVALID');
    expect(() => readBoundedSamePlan('probe', 'ts', args, {})).toThrow('REQUIRES_RUST_SAME');
    for (const key of ['XLN_HLT_MIN_SETTLED_SWAP_TPS', 'XLN_LOCAL_PROD_SMOKE_AUTHORITY_RESTART',
      'XLN_HLT_AUTHORITY_EVIDENCE', 'XLN_HLT_ECONOMIC_GATE_DIR', 'XLN_HLT_PARITY_RECORDING']) {
      expect(() => readBoundedSamePlan('probe', 'rust', args, { [key]: '1' })).toThrow('DIAGNOSTIC_ONLY');
    }
  }
  for (const args of [config(1_200, 10), config(1_200, 10, 3), config(1_200, 5, 4)]) {
    expect(() => readBoundedSamePlan('probe', 'rust', args, {})).toThrow('PROBE_INVALID');
  }
});

test('continuous mode requires explicit Rust same, real process density and exact 20 s cadence', () => {
  const args = config(1_200, 10);
  expect(readBoundedSamePlan(undefined, 'rust', args)).toBeUndefined();
  expect(readBoundedSamePlan('0', 'rust', args)).toBeUndefined();
  expect(() => readBoundedSamePlan('yes', 'rust', args)).toThrow('FLAG_INVALID');
  expect(() => readBoundedSamePlan('1', 'ts', args)).toThrow('REQUIRES_RUST_SAME');
  for (const profile of [
    config(1_100, 10),
    config(1_200, 12),
    config(1_000, 1, 5),
    { ...args, rounds: 199 },
    config(1_200, 10, 20, 3, 1),
    config(1_200, 10, 20, 2, 3),
  ]) {
    expect(() => readBoundedSamePlan('1', 'rust', profile)).toThrow('PLAN_INVALID');
  }
  for (const users of [1_200, 2_000, 2_400]) {
    for (const rate of [5, 10]) {
      expect(readBoundedSamePlan('1', 'rust', config(users, rate))).toEqual({ users, rounds: rate * 20 });
    }
  }
});

test('queue admission and offer-only commits cannot recycle any of the 32 Account slots', () => {
  expect(cap).toBe(32);
  const window = new BoundedSameWindow(trader, hub, ids, start);
  for (let i = 0; i < cap; i++) window.stage(input(i))();
  expect(() => window.stage(input(cap))).toThrow('EXHAUSTED');
  const placed = placement(start, 0, cap);
  window.committed(start, placed, undefined, []);
  window.committed(placed, undefined, undefined, ids.slice(0, cap));
  expect(() => window.stage(input(cap))).toThrow('EXHAUSTED');
  expect(() => window.assertComplete()).toThrow('INCOMPLETE');
});

test('one signed resolution releases exactly one slot, including a combined ACK + successor', () => {
  const window = new BoundedSameWindow(trader, hub, ids, start);
  for (let i = 0; i < cap; i++) window.stage(input(i))();
  const placed = placement(start, 0, cap);
  window.committed(start, placed, undefined, []);
  const resolved = frame(6, placed.stateHash, [fill(0)]);
  window.committed(resolved, undefined, ack(resolved), ids.slice(1, cap));
  window.stage(input(cap))();
  window.committed(resolved, undefined, ack(resolved), ids.slice(1, cap));
  expect(() => window.stage(input(cap + 1))).toThrow('EXHAUSTED');
  expect(() => window.stage(input(0))).toThrow('ORDER_SEQUENCE');
});

test('wrong, missing, unsigned or misrouted ACK and partial fills cannot retire an obligation', () => {
  const window = new BoundedSameWindow(trader, hub, ids.slice(0, 1), start);
  window.stage(input(0))();
  const unpaired = frame(5, start.stateHash, [fill(0)]);
  expect(() => window.committed(unpaired, undefined, ack(unpaired), [])).toThrow('UNPAIRED_FILL');
  const placed = placement(start, 0, 1);
  window.committed(start, placed, undefined, []);
  window.committed(placed, undefined, undefined, ids.slice(0, 1));
  const resolved = frame(6, placed.stateHash, [fill(0)]);
  const good = ack(resolved);
  for (const invalid of [
    undefined, { ...good, counterpartyEntityId: trader },
    { ...good, response: { ...good.response, toEntityId: trader } },
    ...[{ frameHash: start.stateHash }, { height: 4 }, { frameHanko: '' }].map(fields => ({
      ...good, response: { ...good.response, ack: { ...good.response.ack, ...fields } },
    })),
  ]) {
    expect(() => window.committed(resolved, undefined, invalid, [])).toThrow('ACK_INVALID');
    expect(() => window.assertComplete()).toThrow('INCOMPLETE');
  }
  const partial = fill(0);
  partial.data.fillDenominator = 2n;
  const head = frame(6, placed.stateHash, [partial]);
  expect(() => window.committed(head, undefined, ack(head), [])).toThrow('FILL_INVALID');
  expect(() => window.committed(resolved, undefined, good, ids.slice(0, 1))).toThrow('OPEN_INVALID');
  window.committed(resolved, undefined, good, []);
  window.assertComplete();
});

test('200 rounds fund all debit and receive windows and drain without enlarging Account frames', () => {
  for (const plan of [...orders.makerPlans, ...orders.takerPlans]) {
    expect(plan.offers.length).toBe(200);
    for (const [token, credit] of [[1, plan.quoteCredit], [2, plan.baseCredit]] as const) {
      let give = 0n, want = 0n;
      for (const tx of plan.offers) {
        if (tx.type !== 'placeSwapOffer') throw new Error('HLT_BOUNDED_TEST_ORDER_TYPE');
        if (token === tx.data.giveTokenId) give += tx.data.giveAmount;
        if (token === tx.data.wantTokenId) want += tx.data.wantAmount;
      }
      expect(credit).toBe(give + want);
      const initial = token === 1 && credit < HLT_FAUCET_AMOUNT ? HLT_FAUCET_AMOUNT : credit;
      expect(initial >= give).toBe(true);
      expect(requiredReceiveCreditForOffers(initial, token, plan.offers)).toBe(initial + want);
    }
  }
  const window = new BoundedSameWindow(trader, hub, ids, start);
  let head = start;
  for (let i = 0; i < ids.length; i += cap) {
    const txs: AccountTx[] = [];
    for (let j = i; j < Math.min(ids.length, i + cap); j++) {
      window.stage(input(j))();
      txs.push(fill(j));
    }
    expect(txs.length).toBeLessThanOrEqual(MAX_ACCOUNT_FRAME_TXS);
    const placed = placement(head, i, txs.length);
    window.committed(head, placed, undefined, []);
    head = frame(placed.height + 1, placed.stateHash, txs);
    window.committed(head, undefined, ack(head), []);
  }
  window.assertComplete();
});

test('verifyBoundedSameComplete validates sharded worker counts across a 200-user OS process', async () => {
  const sockets = new HostBatchSockets();
  let reportedFirstWorkerUsers = 100;
  const serverA = serveHostControl(sockets.directory, 29001, () =>
    new Response(serializeTaggedJson({ ok: true, pid: process.pid, users: reportedFirstWorkerUsers, rounds: 10 })));
  const serverB = serveHostControl(sockets.directory, 29002, () =>
    new Response(serializeTaggedJson({ ok: true, pid: process.pid, users: 100, rounds: 10 })));
  try {
    const hostA = sockets.createIngress({ id: 'load-host-0:worker-0', authKey: 'a', port: 29001 });
    const hostB = sockets.createIngress({ id: 'load-host-0:worker-100', authKey: 'b', port: 29002 });
    const lane = (hostIngress: typeof hostA) =>
      ({ child: { proc: { pid: process.pid } }, hostIngress } as unknown as LaneRuntime);
    const lanes = [
      ...Array.from({ length: 100 }, () => lane(hostA)),
      ...Array.from({ length: 100 }, () => lane(hostB)),
    ];
    await verifyBoundedSameComplete({ users: 200, rounds: 10 }, hub, lanes);
    reportedFirstWorkerUsers = 200;
    await expect(verifyBoundedSameComplete({ users: 200, rounds: 10 }, hub, lanes))
      .rejects.toThrow('HLT_BOUNDED_SAME_COMPLETE_MISMATCH:load-host-0:worker-0');
  } finally {
    serverA.stop(true);
    serverB.stop(true);
    sockets.close();
  }
});

test('worker timing starts at actual reservation and samples each verified release once', () => {
  let now = 0;
  const profile = createBoundedSameProfile('1', 1, 2, () => now)!;
  const window = new BoundedSameWindow(trader, hub, ids.slice(0, 2), start, undefined, profile.account());
  const reserve = window.stage(input(0));
  now = 50;
  reserve();
  now = 70;
  window.stage(input(1))();
  const placed = placement(start, 0, 2);
  window.committed(start, placed, undefined, []);
  const resolved = frame(6, placed.stateHash, [fill(1), fill(0)]);
  now = 100;
  expect(() => window.committed(resolved, undefined, undefined, [])).toThrow('ACK_INVALID');
  expect(() => window.committed(resolved, undefined, ack(resolved), ids.slice(0, 1))).toThrow('OPEN_INVALID');
  now = 120;
  window.committed(resolved, undefined, ack(resolved), []);
  window.committed(resolved, undefined, ack(resolved), []);
  window.assertComplete();
  expect(profile.finish('complete')).toEqual({
    status: 'complete', users: 1, rounds: 2, admitted: 2, released: 2, outstanding: 0,
    peakPerTrader: 2, reachedLimit: 0, maxOldestAtLimitMs: null, oldestAtRejectionMs: null,
    admissionToRelease: { p50Ms: 50, p95Ms: 70, p99Ms: 70, maxMs: 70 },
  });
  expect(profile.finish('interrupted')).toBeUndefined();
});

test('a full trader records oldest ages separately from completed latencies and other traders', () => {
  let now = 0;
  const profile = createBoundedSameProfile('1', 2, ids.length, () => now)!;
  profile.account().admitted('other');
  const window = new BoundedSameWindow(trader, hub, ids, start, undefined, profile.account());
  for (let i = 0; i < cap; i++) {
    now += 10;
    window.stage(input(i))();
  }
  now += 100;
  expect(() => window.stage(input(cap))).toThrow('EXHAUSTED');
  expect(profile.finish('interrupted')).toEqual({
    status: 'interrupted', users: 2, rounds: ids.length, admitted: cap + 1, released: 0, outstanding: cap + 1,
    peakPerTrader: cap, reachedLimit: 1, maxOldestAtLimitMs: 310, oldestAtRejectionMs: 410,
    admissionToRelease: null,
  });
});

test('worker profile is opt-in and percentiles include more than the default 4096 samples', () => {
  for (const flag of [undefined, '0']) expect(createBoundedSameProfile(flag, 1, 1)).toBeUndefined();
  expect(() => createBoundedSameProfile('true', 1, 1)).toThrow('PROFILE_INVALID');
  let now = 0;
  const profile = createBoundedSameProfile('1', 25, 200, () => now)!;
  for (let trader = 0; trader < 25; trader++) {
    const timing = profile.account();
    for (let i = 0; i < 200; i++) {
      const id = String(i);
      timing.admitted(id);
      now += trader * 200 + i + 1;
      timing.released(new Set([id]));
    }
  }
  expect(profile.finish('complete')?.admissionToRelease).toEqual({
    p50Ms: 2500, p95Ms: 4750, p99Ms: 4950, maxMs: 5000,
  });
});
