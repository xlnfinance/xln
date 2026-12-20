/**
 * Idle self-termination arms on test/benchmark stands only, and fires only
 * when nothing at all happened for the whole window.
 */
import { describe, expect, test } from 'bun:test';

import { idleShutdownTimeoutMs, startIdleShutdownWatch } from '../../core/support/process/idle-shutdown';

describe('idle shutdown watch', () => {
  test('stays off in production and arms on a stand marker', () => {
    expect(idleShutdownTimeoutMs({})).toBeNull();
    expect(idleShutdownTimeoutMs({ XLN_HLT_USERS: '1000' })).toBe(300_000);
    expect(idleShutdownTimeoutMs({ E2E_BASE_URL: 'https://localhost:8080' })).toBe(300_000);
    // The operator's explicit decision wins, marker or not.
    expect(idleShutdownTimeoutMs({ XLN_NODE_IDLE_TIMEOUT_S: '30' })).toBe(30_000);
  });

  test('fires after a silent window and never while work arrives', async () => {
    const fired: number[] = [];
    const timeoutMs = 500;
    const idle = Promise.withResolvers<number>();
    const watch = startIdleShutdownWatch('test', idleMs => {
      fired.push(idleMs);
      idle.resolve(idleMs);
    }, { timeoutMs, checkEveryMs: 20 });
    try {
      // Span more than one idle window, leaving room for a busy test host.
      for (let tick = 0; tick < 12; tick += 1) {
        await Bun.sleep(50);
        watch.noteActivity();
      }
      expect(fired).toEqual([]);
      expect(await idle.promise).toBeGreaterThanOrEqual(timeoutMs);
      await Bun.sleep(50);
      expect(fired).toHaveLength(1);
    } finally {
      watch.stop();
    }
  });

  test('a null timeout is a watch that can never fire', async () => {
    const fired: number[] = [];
    const watch = startIdleShutdownWatch('test', idleMs => fired.push(idleMs), { timeoutMs: null });
    await Bun.sleep(50);
    watch.noteActivity();
    watch.stop();
    expect(fired).toEqual([]);
  });
});
