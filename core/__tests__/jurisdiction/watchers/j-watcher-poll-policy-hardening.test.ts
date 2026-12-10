import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  J_WATCHER_IDLE_CANONICAL_AUDIT_MS,
  nextWatcherPollWindow,
  nextWatcherRpcBackoffMs,
  shouldAuditCanonicalWatcherState,
} from '../../../jurisdiction/adapter/watcher/observe/watcher-poll-policy';

const idle = {
  currentHead: 42,
  lastObservedHead: 42,
  nowMs: 20_000,
  lastAuditAtMs: 10_000,
  hasRangeWork: false,
  hasPendingHistory: false,
  hasPendingReorg: false,
};

describe('watcher-poll-policy security hardening', () => {
  it('fails closed to audit on NaN/Infinity timestamps, clock rollback, or null input', () => {
    assert.equal(shouldAuditCanonicalWatcherState(null as unknown as typeof idle), true);
    assert.equal(shouldAuditCanonicalWatcherState({ ...idle, nowMs: Number.NaN }), true);
    assert.equal(shouldAuditCanonicalWatcherState({ ...idle, lastAuditAtMs: Number.POSITIVE_INFINITY }), true);
    assert.equal(shouldAuditCanonicalWatcherState({ ...idle, nowMs: 5_000, lastAuditAtMs: 10_000 }), true);
    assert.equal(shouldAuditCanonicalWatcherState(idle), false);
    assert.equal(
      shouldAuditCanonicalWatcherState({ ...idle, nowMs: idle.lastAuditAtMs + J_WATCHER_IDLE_CANONICAL_AUDIT_MS }),
      true,
    );
  });

  it('prevents NaN, negative, and Infinity poll windows and enforces strict boolean committed', () => {
    assert.equal(nextWatcherPollWindow(Number.NaN, true, 100), 2);
    assert.equal(nextWatcherPollWindow(-10, true, 100), 2);
    assert.equal(nextWatcherPollWindow(10, true, Number.NaN), 20);
    assert.equal(nextWatcherPollWindow(10, true, -5), 20);
    assert.equal(nextWatcherPollWindow(Number.POSITIVE_INFINITY, false, 100), 1);
    assert.equal(nextWatcherPollWindow(20, 'false' as unknown as boolean, 100), 10);
    assert.equal(nextWatcherPollWindow(20, true, 100), 40);
  });

  it('prevents NaN, negative, and Infinity RPC backoff bypasses and enforces strict boolean committed', () => {
    assert.equal(nextWatcherRpcBackoffMs(Number.NaN, false), 1_000);
    assert.equal(nextWatcherRpcBackoffMs(Number.NaN, true), 0);
    assert.equal(nextWatcherRpcBackoffMs(-500, true), 0);
    assert.equal(nextWatcherRpcBackoffMs(-500, false), 1_000);
    assert.equal(nextWatcherRpcBackoffMs(Number.POSITIVE_INFINITY, true), 0);
    assert.equal(nextWatcherRpcBackoffMs(Number.POSITIVE_INFINITY, false), 1_000);
    assert.equal(nextWatcherRpcBackoffMs(2_000, 'false' as unknown as boolean), 4_000);
    assert.equal(nextWatcherRpcBackoffMs(2_000, true), 1_500);
    assert.equal(nextWatcherRpcBackoffMs(20_000, false), 30_000);
  });
});
