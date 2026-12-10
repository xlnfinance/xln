import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_STORAGE_WRITE_TIMEOUT_MS,
  RuntimeStorageWriteTimeoutError,
  shouldRequireCanonicalStorageAudit,
  waitForRuntimeProcessingIdle,
  withStorageWriteDeadline,
} from '../../../../node/storage/commit/commit-deadline';

const origTimeoutEnv = process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];

afterEach(() => {
  if (origTimeoutEnv === undefined) {
    delete process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
  } else {
    process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = origTimeoutEnv;
  }
});

describe('storage commit-deadline hardening', () => {
  it('rejects hex, scientific notation, whitespace, and >32-bit setTimeout overflow in XLN_STORAGE_WRITE_TIMEOUT_MS', async () => {
    const fakeEnv = { state: { height: 1 }, runtimeId: 'rt-1' } as never;
    for (const bad of ['0x100', '1e3', '', '   ', '-5', '0', '12.5', String(MAX_STORAGE_WRITE_TIMEOUT_MS + 1)]) {
      process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = bad;
      await assert.rejects(
        () => withStorageWriteDeadline(fakeEnv, async () => 'ok'),
        RangeError,
        `expected RangeError for XLN_STORAGE_WRITE_TIMEOUT_MS=${JSON.stringify(bad)}`,
      );
    }
  });

  it('rejects NaN, Infinity, negative, zero, fractional, and >32-bit timeoutMs in waitForRuntimeProcessingIdle', async () => {
    const deps = {
      waitForPromiseBeforeTimeout: async () => true,
    } as never;
    const env = { infrastructure: { processingPromise: Promise.resolve() } } as never;

    for (const bad of [NaN, Infinity, -Infinity, 0, -100, 1.5, MAX_STORAGE_WRITE_TIMEOUT_MS + 1, '1000', Symbol('t')]) {
      await assert.rejects(
        () => waitForRuntimeProcessingIdle(deps, env, bad as never),
        RangeError,
        `expected RangeError for timeoutMs=${typeof bad === 'symbol' ? bad.toString() : String(bad)}`,
      );
    }
  });

  it('clamps clock rollback in waitForRuntimeProcessingIdle so remaining never exceeds timeoutMs', async () => {
    const observedRemaining: number[] = [];
    const origDateNow = Date.now;
    let call = 0;
    Date.now = () => (call++ === 0 ? 10_000 : 5_000); // clock stepped backward by 5000ms
    try {
      const env = { infrastructure: { processingPromise: Promise.resolve() } } as {
        infrastructure: { processingPromise: Promise<void> | null };
      };
      const deps = {
        waitForPromiseBeforeTimeout: async (_p: Promise<unknown>, ms: number) => {
          observedRemaining.push(ms);
          env.infrastructure.processingPromise = null;
          return true;
        },
      } as never;
      const idle = await waitForRuntimeProcessingIdle(deps, env as never, 1_000);
      assert.equal(idle, true);
      assert.deepEqual(observedRemaining, [1_000]);
    } finally {
      Date.now = origDateNow;
    }
  });

  it('guards shouldRequireCanonicalStorageAudit against prototype inheritance, Symbol, and null-proto values', () => {
    const inheritedEnv = Object.create({ XLN_STORAGE_VERIFY_CANONICAL: 'true' });
    assert.equal(shouldRequireCanonicalStorageAudit({ env: inheritedEnv }), false);
    assert.equal(
      shouldRequireCanonicalStorageAudit({ env: { XLN_STORAGE_VERIFY_CANONICAL: Symbol('x') as unknown as string } }),
      false,
    );
    assert.equal(
      shouldRequireCanonicalStorageAudit({ env: { XLN_STORAGE_VERIFY_CANONICAL: Object.create(null) } }),
      false,
    );
    assert.equal(shouldRequireCanonicalStorageAudit({ env: { XLN_STORAGE_VERIFY_CANONICAL: ' true ' } }), true);
    assert.equal(shouldRequireCanonicalStorageAudit({ env: { XLN_STORAGE_VERIFY_CANONICAL: '0' } }), false);
  });

  it('safely formats Symbol and null-prototype values in RuntimeStorageWriteTimeoutError', () => {
    const err = new RuntimeStorageWriteTimeoutError(
      100,
      1,
      Symbol('rt') as unknown as string,
      Object.create(null) as unknown as string,
    );
    assert.ok(err instanceof RuntimeStorageWriteTimeoutError);
    assert.match(err.message, /STORAGE_WRITE_TIMEOUT/);
    assert.match(err.message, /Symbol\(rt\)/);
  });

  it('resolves valid operations within configured storage write deadline', async () => {
    process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = '500';
    const fakeEnv = { state: { height: 7 }, runtimeId: 'rt-ok' } as never;
    const result = await withStorageWriteDeadline(fakeEnv, async markProgress => {
      markProgress('flush');
      return 42;
    });
    assert.equal(result, 42);
  });
});
