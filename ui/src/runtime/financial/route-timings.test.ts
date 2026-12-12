import { expect, test } from 'bun:test';
import type { PaymentTerminalEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { RouteTimings, routeKey } from './route-timings';

const scope = { runtimeId: 'runtime', network: 'stack:1:account', tokenId: 1 };
const route = { path: ['payer', 'relay', 'shop'], senderAmount: 104n, recipientAmount: 100n, totalFee: 4n, hops: [] };
const submission = { ...scope, route, description: 'order #481', height: 9 };
const initiated = {
  fromEntity: 'payer', toEntity: 'shop', tokenId: 1, amount: '100', route: route.path,
  hashlock: 'htlc-one', description: submission.description,
};
const finalized: PaymentTerminalEvent = {
  runtimeId: scope.runtimeId, height: 12, name: 'HtlcFinalized',
  data: { ...initiated, toEntity: 'relay', finalizedInMs: 2 },
};

function fixture() {
  let time = 100_000;
  let stored = '';
  const storage = {
    getItem: () => stored || null,
    setItem: (_key: string, value: string) => { stored = value; },
  };
  const reload = () => new RouteTimings(() => storage, () => time, () => time);
  const history = reload();
  const measure = (duration: number, hashlock = 'htlc-one') => {
    history.begin(submission);
    time += Math.floor(duration / 2);
    history.initiated(scope.runtimeId, 10, { ...initiated, hashlock });
    time += Math.ceil(duration / 2);
    history.terminal({ ...finalized, data: { ...finalized.data, hashlock } });
  };
  return {
    history, measure, reload, storage,
    advance: (ms: number) => { time += ms; },
    timing: () => history.timings(scope, [route]).get(routeKey(route)),
  };
}

test('starts at submit, waits for committed sender finalization and ignores receipt replays', () => {
  const { history, advance, timing } = fixture();
  history.begin(submission);
  advance(100);
  expect(timing()).toBeUndefined();
  history.initiated(scope.runtimeId, 10, initiated);
  advance(40);
  history.terminal({ ...finalized, name: 'HtlcReceived' });
  history.terminal({ ...finalized, runtimeId: 'other' });
  history.terminal({ ...finalized, data: { ...finalized.data, hashlock: 'other' } });
  history.terminal({ ...finalized, height: 8 });
  expect(timing()).toBeUndefined();
  advance(13);
  history.terminal(finalized);
  advance(100);
  history.terminal(finalized);
  // Explicitly ignore runtime's 2ms elapsed value, which excludes client submission.
  expect(timing()).toMatchObject({ ms: 153, samples: 1 });
});

test('an old initiation, different order, token, amount or route cannot borrow a submission', () => {
  const { history, advance, timing } = fixture();
  history.begin(submission);
  history.initiated(scope.runtimeId, 9, initiated);
  history.initiated('foreign', 10, initiated);
  for (const changed of [
    { tokenId: 2 }, { description: 'order #482' }, { amount: '99' },
    { toEntity: 'other' }, { route: ['payer', 'relay', 'secondary', 'shop'] },
  ]) history.initiated(scope.runtimeId, 10, { ...initiated, ...changed });
  advance(102);
  history.terminal(finalized);
  expect(timing()).toBeUndefined();
});

test('failures, dispatch rejection, overlapping identical intents and abandoned timers add no samples', () => {
  const { history, measure, advance, timing } = fixture();
  const rejected = history.begin(submission);
  rejected();
  history.initiated(scope.runtimeId, 10, initiated);
  advance(70);
  history.terminal(finalized);
  history.begin(submission);
  history.initiated(scope.runtimeId, 10, initiated);
  advance(30);
  history.terminal({ ...finalized, name: 'HtlcFailed' });
  history.terminal(finalized);
  history.begin(submission);
  history.begin(submission);
  history.initiated(scope.runtimeId, 10, initiated);
  advance(70);
  history.terminal(finalized);
  measure(60_001);
  expect(timing()).toBeUndefined();
});

test('successful history persists as opaque keys and expires after 24h, scoped to runtime, network, token and path', () => {
  const { reload, storage, measure, advance, timing } = fixture();
  measure(95);
  const restored = reload();
  expect(restored.timings(scope, [route]).get(routeKey(route))).toMatchObject({ ms: 95, samples: 1 });
  for (const patch of [{ network: 'stack:2:account' }, { runtimeId: 'second' }, { tokenId: 2 }]) {
    expect(restored.timings({ ...scope, ...patch }, [route]).size).toBe(0);
  }
  for (const path of [['payer', 'relay', 'elsewhere'], ['payer', 'other', 'shop'], ['another', 'relay', 'shop']]) {
    expect(restored.timings(scope, [{ ...route, path }]).size).toBe(0);
  }
  for (const raw of ['payer', 'relay', 'shop', initiated.hashlock, submission.description]) {
    expect(storage.getItem()).not.toContain(raw);
  }
  advance(24 * 60 * 60 * 1000);
  expect(timing()).toBeUndefined();
  expect(reload().timings(scope, [route]).size).toBe(0);
});

test('uses a rolling median of the latest seven observations and drops malformed persisted history', () => {
  const { measure, timing, storage, reload } = fixture();
  [9_000, 8_000, 400, 100, 90, 130, 105, 120, 55_000].forEach((ms, i) => measure(ms, 'htlc-' + i));
  expect(timing()).toMatchObject({ ms: 120, samples: 7 });
  storage.setItem('', '[null,{"key":7}]');
  expect(reload().timings(scope, [route]).size).toBe(0);
  storage.setItem('', 'invalid json');
  expect(reload().timings(scope, [route]).size).toBe(0);
});
