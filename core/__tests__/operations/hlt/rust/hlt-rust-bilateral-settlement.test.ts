import { expect, test } from 'bun:test';
import {
  assertRestartMatchesLive, decodeRustBilateralRestartPlan, verifyRestoredRustBilateralHeads, verifyRustBilateralHeads,
} from '../../../../scripts/operations/hlt/rust/rust-h1-bilateral';

const hex = (n: number, digits = 64): string => `0x${n.toString(16).padStart(digits, '0')}`;
const hub = hex(500);
const runtimeHeight = 71;
const accountsRoot = hex(50_000);

const pair = (i: number) => {
  const entityId = hex(i % 2 === 0 ? i + 1 : 1_000 + i);
  const entry = { runtimeId: hex(2_000 + i, 40), entityId };
  const account = {
    accountKey: i % 2 === 0 ? `${entityId}:${hub}` : `${hub}:${entityId}`,
    currentHeight: 20 + i, currentStateHash: hex(3_000 + i),
    pendingFrame: false, pendingProposal: false, mempool: 0,
  };
  return {
    entry,
    user: { ...entry, counterpartyEntityId: hub, ...account },
    native: { counterpartyEntityId: entityId, ...account },
  };
};

const host = (pairs: readonly ReturnType<typeof pair>[]) => ({
  entries: pairs.map(row => row.entry), response: { ok: true, accounts: pairs.map(row => row.user) },
});
const page = (accounts: readonly unknown[]) => ({
  ok: true, hubEntityId: hub, runtimeHeight, runtimeFrameHash: hex(4_000), accountsRoot, accounts,
});
const a = pair(0), b = pair(1);
const check = (user: unknown, native: unknown) => verifyRustBilateralHeads(hub, runtimeHeight, 1, [
  { entries: [a.entry], response: { ok: true, accounts: [user] } },
], [page([native])]);

test('same-J verifies both entity orders and every page across a non-financial Runtime wake', () => {
  const pairs = Array.from({ length: 257 }, (_, i) => pair(i));
  const users = [host(pairs.slice(0, 23)), host(pairs.slice(23))];
  const first = page(pairs.slice(0, 256).map(row => row.native));
  const last = { ...page([pair(256).native]), runtimeHeight: 72, runtimeFrameHash: hex(4_001) };
  const result = verifyRustBilateralHeads(hub, runtimeHeight, 257, users, [first, last]);
  expect(result).toMatchObject({ accounts: 257, pages: 2, firstRuntimeHeight: 71,
    runtimeHeight: 72, runtimeFrameHash: hex(4_001), accountsRoot });
  expect(result.headsHash).toMatch(/^0x[0-9a-f]{64}$/);
  expect(() => verifyRustBilateralHeads(hub, runtimeHeight, 257, users, [first])).toThrow('COVERAGE');
  expect(() => verifyRustBilateralHeads(hub, runtimeHeight, 257, users, [first, {
    ...last, accounts: [{ ...pair(256).native, currentStateHash: hex(99) }],
  }])).toThrow('MISMATCH');
  for (const mismatch of [{ accountsRoot: hex(5_001) }, { runtimeHeight: 70 }, { runtimeHeight: 71 }]) {
    expect(() => verifyRustBilateralHeads(hub, runtimeHeight, 257, users, [first, { ...last, ...mismatch }]))
      .toThrow('HUB_SNAPSHOT');
  }
});

test('same-J rejects omitted, duplicated, reordered and wrong-runtime accounts even with equal counts', () => {
  const run = (users: ReturnType<typeof host>[], native: readonly unknown[]) =>
    verifyRustBilateralHeads(hub, runtimeHeight, 2, users, [page(native)]);
  expect(() => run([host([a])], [a.native])).toThrow('COVERAGE');
  expect(() => run([host([a, b])], [a.native])).toThrow('HUB_COVERAGE');
  expect(() => run([host([a, b])], [b.native, a.native])).toThrow('IDENTITY');
  expect(() => run([host([a, b])], [a.native, a.native])).toThrow('IDENTITY');
  expect(() => run([host([a]), host([a])], [a.native, a.native])).toThrow('LANE');
  expect(() => run([host([a, { ...b, entry: { ...b.entry, runtimeId: a.entry.runtimeId } }])], [a.native, b.native]))
    .toThrow('LANE');
  expect(() => check({ ...a.user, runtimeId: b.entry.runtimeId }, a.native)).toThrow('IDENTITY');
  expect(() => check({ ...a.user, counterpartyEntityId: b.entry.entityId }, a.native)).toThrow('IDENTITY');
  expect(() => check(a.user, { ...a.native, accountKey: b.native.accountKey })).toThrow('IDENTITY');
});

test('same-J requires a positive certified height and exact independent state hash on both sides', () => {
  expect(() => check(a.user, { ...a.native, currentHeight: 21 })).toThrow('MISMATCH');
  expect(() => check({ ...a.user, currentStateHash: hex(99) }, a.native)).toThrow('MISMATCH');
  const { currentStateHash, ...noHash } = a.native;
  expect(() => check(a.user, noHash)).toThrow('missing=currentStateHash');
  expect(() => check(a.user, { ...noHash, accountsRoot: currentStateHash })).toThrow('missing=currentStateHash');
  for (const malformed of [null, '', hex(0), hex(99, 40), hex(171).toUpperCase()]) {
    expect(() => check({ ...a.user, currentStateHash: malformed }, { ...a.native, currentStateHash: malformed }))
      .toThrow('HLT_BILATERAL_HASH');
  }
  for (const invalid of [0, '20', null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => check(a.user, { ...a.native, currentHeight: invalid })).toThrow('HEIGHT');
  }
});

test('same-J rejects any unconfirmed work and missing queue evidence on either side', () => {
  for (const pending of [{ pendingFrame: true }, { pendingProposal: true }, { mempool: 1 }, { mempool: '0' }]) {
    expect(() => check({ ...a.user, ...pending }, a.native)).toThrow('PENDING');
    expect(() => check(a.user, { ...a.native, ...pending })).toThrow('PENDING');
  }
  const { pendingProposal: _pending, ...missing } = a.user;
  expect(() => check(missing, a.native)).toThrow('missing=pendingProposal');
  expect(() => verifyRustBilateralHeads(hub, runtimeHeight, 0, [], [])).toThrow('COVERAGE');
});

test('restart checks every restored pair and pins every page to the exact retained Runtime head', () => {
  const pairs = Array.from({ length: 257 }, (_, i) => pair(i));
  const first = page(pairs.slice(0, 256).map(row => row.native));
  const tail = pair(256).native;
  const last = page([tail]);
  const anchor = { height: runtimeHeight, runtimeFrameHash: first.runtimeFrameHash, accountsRoot };
  const verified = verifyRustBilateralHeads(hub, runtimeHeight, pairs.length, [host(pairs)], [first, last]);
  const plan = decodeRustBilateralRestartPlan({
    hubEntityId: hub, counterpartyEntityIds: pairs.map(row => row.entry.entityId), headsHash: verified.headsHash,
  });
  const check = (...pages: unknown[]) => verifyRestoredRustBilateralHeads(plan, anchor, pages);
  expect(check(first, last)).toEqual(verified);
  expect(() => check(first)).toThrow('COVERAGE');
  for (const change of [{ runtimeHeight: 72 }, { runtimeFrameHash: hex(4_001) }, { accountsRoot: hex(5_001) }]) {
    expect(() => check({ ...first, ...change }, last)).toThrow('RESTART_ANCHOR');
    expect(() => check(first, { ...last, ...change })).toThrow('RESTART_ANCHOR');
  }
  expect(() => check(first, page([{ ...tail, currentStateHash: hex(90) }]))).toThrow('RESTART_DIGEST');
  expect(() => check(first, page([{ ...tail, currentHeight: 1 }]))).toThrow('RESTART_DIGEST');
  expect(() => check(first, page([{ ...tail, pendingProposal: true }]))).toThrow('PENDING');
  expect(() => check(first, page([a.native]))).toThrow('IDENTITY');
});

test('restart plan admits only canonical public counterparties and a nonzero reference digest', () => {
  const plan = { hubEntityId: hub, counterpartyEntityIds: [a.entry.entityId], headsHash: hex(90) };
  for (const ids of [[], [hub], [null], [1], [a.entry.runtimeId], [a.entry.entityId, a.entry.entityId]]) {
    expect(() => decodeRustBilateralRestartPlan({ ...plan, counterpartyEntityIds: ids })).toThrow('RESTART_PLAN');
  }
  expect(() => decodeRustBilateralRestartPlan({ ...plan, extra: 0 })).toThrow('RESTART_PLAN');
  expect(() => decodeRustBilateralRestartPlan({ ...plan, headsHash: hex(0) })).toThrow('BILATERAL_HASH');
});

test('restart binds the independent live receipt to the restored population, forest and signed heads', () => {
  const heads = check(a.user, a.native);
  const live = { users: 1, bilateralHeads: heads };
  assertRestartMatchesLive(heads, live, 1);
  for (const change of [{ accounts: 2 }, { accountsRoot: hex(6) }, { headsHash: hex(5) }]) {
    expect(() => assertRestartMatchesLive({ ...heads, ...change }, live, 1)).toThrow('RESTART_LIVE');
  }
  expect(() => assertRestartMatchesLive(heads, live, 2)).toThrow('RESTART_LIVE');
  expect(() => assertRestartMatchesLive(heads, { ...live, users: 2 }, 1)).toThrow('RESTART_LIVE');
});
