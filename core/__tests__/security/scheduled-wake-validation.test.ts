import { describe, expect, test } from 'bun:test';
import {
  assertScheduledWakeMatchesState,
  getScheduledWakeFrameOrderError,
  type ScheduledWakeTx,
} from '../../entity/scheduler/wake/scheduled-wake-validation';
import type { EntityState } from '../../entity/types';
import type { EntityTx } from '../../types/entity-tx';

const makeState = (overrides: Record<string, unknown> = {}): EntityState => ({
  timestamp: 1_700_000_000_000,
  height: 1,
  config: {
    validators: ['0xvalidator1'],
    shares: { '0xvalidator1': 1n },
    threshold: 1n,
  },
  ...overrides,
} as unknown as EntityState);

const makeWakeTx = (dataOverrides: Record<string, unknown> = {}): ScheduledWakeTx => ({
  type: 'scheduledWake',
  data: {
    version: 1,
    proposerSignerId: '0xvalidator1',
    dueAt: 1_700_000_000_000,
    jobs: [{ dueAt: 1_700_000_000_000, id: 'hook-1', kind: 'hook' }],
    ...dataOverrides,
  },
} as unknown as ScheduledWakeTx);

describe('scheduled wake validation hardening', () => {
  test('accepts valid scheduled wake and valid frame order', () => {
    expect(() => assertScheduledWakeMatchesState(makeState(), makeWakeTx())).not.toThrow();
    expect(getScheduledWakeFrameOrderError([makeWakeTx() as unknown as EntityTx])).toBe(null);
  });

  test('throws typed error instead of TypeError when proposerSignerId is non-string or tx.data is null', () => {
    expect(() =>
      assertScheduledWakeMatchesState(makeState(), makeWakeTx({ proposerSignerId: null })),
    ).toThrow('SCHEDULED_WAKE_PROPOSER_MISMATCH');
    expect(() =>
      assertScheduledWakeMatchesState(makeState(), { type: 'scheduledWake', data: null } as unknown as ScheduledWakeTx),
    ).toThrow('SCHEDULED_WAKE_PROPOSER_MISMATCH');
  });

  test('rejects NaN state.timestamp instead of bypassing future-wake check', () => {
    expect(() =>
      assertScheduledWakeMatchesState(makeState({ timestamp: Number.NaN }), makeWakeTx()),
    ).toThrow('SCHEDULED_WAKE_INVALID_PAYLOAD');
  });

  test('rejects sparse jobs array and unexpected extra keys on wake jobs without TypeError', () => {
    const sparseJobs: unknown[] = [{ dueAt: 1_700_000_000_000, id: 'hook-1', kind: 'hook' }];
    sparseJobs.length = 2;
    expect(() =>
      assertScheduledWakeMatchesState(makeState(), makeWakeTx({ jobs: sparseJobs })),
    ).toThrow('SCHEDULED_WAKE_INVALID_PAYLOAD');

    expect(() =>
      assertScheduledWakeMatchesState(
        makeState(),
        makeWakeTx({
          jobs: [{ dueAt: 1_700_000_000_000, id: 'hook-1', kind: 'hook', injected: true }],
        }),
      ),
    ).toThrow('SCHEDULED_WAKE_INVALID_PAYLOAD');
  });

  test('fails closed on sparse holes or null elements in getScheduledWakeFrameOrderError', () => {
    const sparse: EntityTx[] = [makeWakeTx() as unknown as EntityTx];
    sparse.length = 2;
    expect(getScheduledWakeFrameOrderError(sparse)).toContain('SCHEDULED_WAKE_FRAME_ORDER_INVALID');
    expect(getScheduledWakeFrameOrderError([null as unknown as EntityTx])).toContain('SCHEDULED_WAKE_FRAME_ORDER_INVALID');
  });
});
