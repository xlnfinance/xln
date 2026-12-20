import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { readWalletRevision, verifyWalletReport } from '../../../scripts/operations/production/browser/wallet-gate';

const payment = 'e2e-payment.spec.ts';
const loan = 'lending/e2e-principal.spec.ts';
const spec = (file: string, id = file) => ({
  file, id, ok: true,
  tests: [{
    projectName: 'chromium', expectedStatus: 'passed', status: 'expected',
    results: [{ status: 'passed', retry: 0, errors: [] }],
  }],
});
const report = (...specs: ReturnType<typeof spec>[]) => ({
  errors: [],
  stats: { expected: specs.length, unexpected: 0, skipped: 0, flaky: 0 },
  suites: [{ specs: [], suites: [{ specs }] }],
});

test('only verified whole files count, including nested suites and multiple cases per file', () => {
  const raw = report(spec(payment), spec(payment, 'second'), spec(loan));
  expect(verifyWalletReport(raw, [payment, loan])).toEqual({ passed: 3, files: [payment, loan] });
  expect(() => verifyWalletReport(raw, [payment])).toThrow('WALLET_REPORT_UNEXPECTED_FILE');
  expect(() => verifyWalletReport(report(spec(payment)), [payment, loan])).toThrow('WALLET_REPORT_MISSING_FILE');
  expect(() => verifyWalletReport(report(spec(payment), spec(payment)), [payment])).toThrow('WALLET_REPORT_SPEC_ID');
  raw.stats.expected++;
  expect(() => verifyWalletReport(raw, [payment, loan])).toThrow('WALLET_REPORT_COUNT_MISMATCH');
});

test('a diagnostic grep never credits a journey, even if all requested files appear', () => {
  const raw = report(spec(payment));
  for (const requested of [[payment], [payment, loan]]) {
    expect(verifyWalletReport(raw, requested, 'receipt')).toEqual({ passed: 1, files: [] });
  }
});

test('a green summary cannot conceal missing results, expected failures, retries or skips', () => {
  for (const status of ['skipped', 'failed', 'timedOut', 'interrupted']) {
    const row = spec(payment);
    row.tests[0]!.results[0]!.status = status;
    expect(() => verifyWalletReport(report(row), [payment])).toThrow('WALLET_REPORT_TEST_NOT_PASSED');
  }
  const row = spec(payment);
  const check = row.tests[0]!;
  check.expectedStatus = 'failed';
  expect(() => verifyWalletReport(report(row), [payment])).toThrow('WALLET_REPORT_TEST_NOT_PASSED');
  check.expectedStatus = 'passed';
  check.results.push({ status: 'passed', retry: 1, errors: [] });
  expect(() => verifyWalletReport(report(row), [payment])).toThrow('WALLET_REPORT_TEST_NOT_PASSED');
  check.results.length = 0;
  expect(() => verifyWalletReport(report(row), [payment])).toThrow('WALLET_REPORT_RESULT');
  const skipped = report(spec(payment));
  skipped.stats.skipped++;
  expect(() => verifyWalletReport(skipped, [payment])).toThrow('WALLET_REPORT_NOT_GREEN:skipped');
});

test('Git failure and a changed HEAD cannot attest a clean run, and initial dirt persists', () => {
  const before = readWalletRevision(import.meta.dir);
  expect(() => readWalletRevision(join(import.meta.dir, 'missing-working-directory'))).toThrow();
  expect(() => readWalletRevision(import.meta.dir, { ...before, gitHead: '0'.repeat(40) }))
    .toThrow('WALLET_GATE_REVISION_CHANGED');
  expect(readWalletRevision(import.meta.dir, { ...before, dirty: true }).dirty).toBe(true);
});

test('a wallet rerun proves exactly one named case without crediting a whole journey', () => {
  const row = { ...spec(payment), title: 'pay once' };
  const verify = (raw: unknown) => verifyWalletReport(raw, [payment], undefined, row.title);
  expect(verify(report(row))).toEqual({ passed: 1, files: [] });
  expect(() => verify(report({ ...row, title: 'pay once more' }))).toThrow('WALLET_REPORT_WRONG_TITLE');
  expect(() => verify(report(row, { ...row, id: 'second' }))).toThrow('WALLET_REPORT_NOT_EXACT');
  row.tests[0]!.results[0]!.retry = 1;
  expect(() => verify(report(row))).toThrow('WALLET_REPORT_TEST_NOT_PASSED');
});
