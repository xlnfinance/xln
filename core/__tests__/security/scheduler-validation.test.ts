import { describe, expect, test } from 'bun:test';
import { validateCrontabState } from '../../entity/scheduler/validation';
import { FinancialDataCorruptionError } from '../../protocol/boundary/validation-primitives';

const makeValidCrontab = () => ({
  tasks: new Map([
    [
      'hubRebalance',
      {
        method: 'hubRebalance',
        intervalMs: 60_000,
        lastRun: 1_700_000_000_000,
        enabled: true,
        params: { maxSteps: 5, label: 'default', dryRun: false },
      },
    ],
  ]),
  hooks: new Map([
    [
      'hook-1',
      {
        id: 'hook-1',
        triggerAt: 1_700_000_060_000,
        type: 'watchdog',
        data: {},
      },
    ],
  ]),
});

describe('scheduler crontab validation hardening', () => {
  test('accepts valid crontab state', () => {
    expect(() => validateCrontabState(makeValidCrontab(), 'crontab')).not.toThrow();
  });

  test('rejects non-positive, fractional, or unsafe task intervalMs', () => {
    for (const badInterval of [0, -100, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const state = makeValidCrontab();
      state.tasks.get('hubRebalance')!.intervalMs = badInterval;
      expect(() => validateCrontabState(state, 'crontab')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects negative, fractional, or unsafe task lastRun and hook triggerAt', () => {
    for (const badTime of [-1, 10.5, Number.MAX_SAFE_INTEGER + 1]) {
      const s1 = makeValidCrontab();
      s1.tasks.get('hubRebalance')!.lastRun = badTime;
      expect(() => validateCrontabState(s1, 'crontab')).toThrow(FinancialDataCorruptionError);

      const s2 = makeValidCrontab();
      s2.hooks.get('hook-1')!.triggerAt = badTime;
      expect(() => validateCrontabState(s2, 'crontab')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects non-finite numeric task params (NaN, Infinity)', () => {
    for (const badParam of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const state = makeValidCrontab();
      state.tasks.get('hubRebalance')!.params.maxSteps = badParam;
      expect(() => validateCrontabState(state, 'crontab')).toThrow(FinancialDataCorruptionError);
    }
  });

  test('rejects unexpected keys on crontab state, task, and hook', () => {
    const s1 = { ...makeValidCrontab(), extraField: 1 };
    expect(() => validateCrontabState(s1, 'crontab')).toThrow(FinancialDataCorruptionError);

    const s2 = makeValidCrontab();
    (s2.tasks.get('hubRebalance') as Record<string, unknown>)['injected'] = true;
    expect(() => validateCrontabState(s2, 'crontab')).toThrow(FinancialDataCorruptionError);

    const s3 = makeValidCrontab();
    (s3.hooks.get('hook-1') as Record<string, unknown>)['injected'] = true;
    expect(() => validateCrontabState(s3, 'crontab')).toThrow(FinancialDataCorruptionError);
  });
});
