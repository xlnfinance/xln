import { expect, test } from 'bun:test';
import {
  assertMixedReplayWork,
  assertRustParityAccountsRootsEqual,
  assertRuntimeHashesEqual,
  decodeTsRuntimeHashes,
  decodeRustParityReport,
} from '../../../../scripts/operations/hlt/replay/evidence/rust-parity-report';

const first = `0x${'11'.repeat(32)}:0x${'22'.repeat(20)}`;
const second = `0x${'33'.repeat(32)}:0x${'44'.repeat(20)}`;
const firstRoot = `0x${'aa'.repeat(32)}`;
const secondRoot = `0x${'bb'.repeat(32)}`;
const roots = { [first]: firstRoot, [second]: secondRoot };
const report = {
  frames: 2,
  verifiedFrames: [
    { height: 3, frameHash: firstRoot, canonicalStateHash: secondRoot, postStateHash: firstRoot },
    { height: 4, frameHash: secondRoot, canonicalStateHash: firstRoot, postStateHash: secondRoot },
  ],
  matchedEconomicSwaps: 1,
  deliveredPayments: 2,
  ingress: 3,
  egress: 4,
  directPayments: 1,
  effectDigestsCompared: 2,
  eventDigestsCompared: 2,
  localContinuationsCompared: 2,
  outboxDigestsCompared: 2,
  postStateHashesCompared: 2,
  runtimeRootsCompared: 3,
  accountsRoots: roots,
};

const native = { benchmark: 'xlnrs-runtime-replay', workers: 1, ...report };
const decodeTrial = (fields: object) =>
  decodeRustParityReport({ benchmark: native.benchmark, workers: native.workers, ...fields }, 1);

test('only the requested engine and worker count can certify a trial', () => {
  expect(() => decodeRustParityReport(native, 4)).toThrow('RUST_WORKERS:expected=4:actual=1');
  expect(() => decodeTrial({ ...report, benchmark: 'matcher' })).toThrow('RUST_BENCHMARK');
  expect(() => decodeTrial({ ...report, workers: '1' })).toThrow('RUST_WORKERS');
});

test('two idle engines cannot certify a mixed workload', () => {
  expect(() => assertMixedReplayWork(report)).not.toThrow();
  for (const key of ['matchedEconomicSwaps', 'deliveredPayments'] as const) {
    expect(() => assertMixedReplayWork({ ...report, [key]: 0 })).toThrow('NO_WORK:' + key);
  }
});

test('Rust plural terminal report retains every Entity and signer Account root', () => {
  expect(decodeTrial(report)).toEqual(report);
});

test('Rust terminal report rejects retired singular roots and empty or non-record root maps', () => {
  const { accountsRoots, ...counts } = report;
  expect(() => decodeTrial({ ...counts, accountsRoot: firstRoot })).toThrow(
    'HLT_MIXED_PARITY_RUST_REPORT_RETIRED_ACCOUNTS_ROOT',
  );
  expect(() => decodeTrial({ ...report, accountsRoot: firstRoot })).toThrow(
    'HLT_MIXED_PARITY_RUST_REPORT_RETIRED_ACCOUNTS_ROOT',
  );
  for (const invalid of [undefined, null, [], new Map(Object.entries(accountsRoots)), {}]) {
    expect(() => decodeTrial({ ...report, accountsRoots: invalid })).toThrow(
      'HLT_MIXED_PARITY_RUST_REPORT_ACCOUNTS_ROOTS',
    );
  }
});

test('Rust terminal roots require canonical bytes32 Entity and address signer keys', () => {
  for (const key of [
    `0x${'11'.repeat(32)}`,
    `0x${'11'.repeat(32)}:h1-hub`,
    `0x${'11'.repeat(32)}:0x${'22'.repeat(32)}`,
    `0x${'AA'.repeat(32)}:0x${'22'.repeat(20)}`,
    `0x${'11'.repeat(32)}:0x${'BB'.repeat(20)}`,
    `${first}:extra`,
  ]) {
    expect(() => decodeTrial({ ...report, accountsRoots: { [key]: firstRoot } })).toThrow(
      'HLT_MIXED_PARITY_RUST_REPORT_ACCOUNTS_ROOTS_KEY',
    );
  }
});

test('Rust terminal roots reject a malformed second root without accepting the first', () => {
  for (const value of [null, 1, '00'.repeat(32), `0x${'AA'.repeat(32)}`, `0x${'aa'.repeat(31)}`]) {
    expect(() => decodeTrial({ ...report, accountsRoots: { ...roots, [second]: value } })).toThrow(
      `HLT_MIXED_PARITY_RUST_REPORT_ACCOUNTS_ROOTS_VALUE:${second}`,
    );
  }
});

test('terminal root comparison ignores object insertion order and compares both owners', () => {
  const expected = decodeTrial(report).accountsRoots;
  const reordered = decodeTrial({
    ...report,
    accountsRoots: { [second]: secondRoot, [first]: firstRoot },
  }).accountsRoots;
  expect(() => assertRustParityAccountsRootsEqual(expected, reordered, 'PARITY')).not.toThrow();
  expect(() => assertRustParityAccountsRootsEqual(expected, { ...roots, [second]: firstRoot }, 'PARITY')).toThrow(
    `PARITY_VALUE:${second}`,
  );
});

test('terminal root comparison rejects missing, extra and changed signer ownership', () => {
  const anotherSigner = `0x${'11'.repeat(32)}:0x${'55'.repeat(20)}`;
  for (const changed of [
    { [first]: firstRoot },
    { ...roots, [anotherSigner]: secondRoot },
    { [first]: firstRoot, [anotherSigner]: secondRoot },
  ]) {
    expect(() => assertRustParityAccountsRootsEqual(roots, changed, 'PARITY')).toThrow('PARITY_KEYS');
  }
  const sameEntity = { [first]: firstRoot, [anotherSigner]: secondRoot };
  expect(() =>
    assertRustParityAccountsRootsEqual(sameEntity, { ...sameEntity, [anotherSigner]: firstRoot }, 'PARITY'),
  ).toThrow(`PARITY_VALUE:${anotherSigner}`);
});

test('exact parity compares every projected hash including intermediate frames', () => {
  const [first, last] = report.verifiedFrames;
  if (!first || !last) throw new Error('fixture');
  const ts = decodeTsRuntimeHashes(report.verifiedFrames, [firstRoot, secondRoot]);
  const actual = decodeTrial(report).verifiedFrames;
  expect(() => assertRuntimeHashesEqual(ts, actual, 'rust-w4')).not.toThrow();
  for (const key of ['frameHash', 'canonicalStateHash', 'postStateHash'] as const) {
    const changed = { ...first, [key]: first[key] === firstRoot ? secondRoot : firstRoot };
    expect(() => assertRuntimeHashesEqual(ts, [changed, last], 'rust-w4')).toThrow(
      `rust-w4:height=3:${key}:expected=${first[key]}:actual=${changed[key]}`,
    );
    expect(() => decodeTrial({ ...report, verifiedFrames: [{ ...first, [key]: null }, last] })).toThrow();
  }
  expect(() => decodeTsRuntimeHashes(report.verifiedFrames, [firstRoot])).toThrow('FRAME_HASH_COUNT');
  expect(() => decodeTrial({ ...report, verifiedFrames: [last] })).toThrow('HASH_COUNT');
  expect(() => assertRuntimeHashesEqual(ts, [last, first], 'ts-w8')).toThrow('height=3:height');
});
