import { expect, test } from 'bun:test';
import { formatClockFaultSentence } from './clock-fault';
import { chainSyncText } from './chain-catchup';
import { formatMoment } from './format';

test('formatClockFaultSentence translates hello skew and RUNTIME_CLOCK_AHEAD cleanly', () => {
  expect(formatClockFaultSentence('WS_RELAY_FATAL Hello timestamp skew too large (172800000ms)')).toBe(
    'The clock of this device is wrong by 2 days. Set the correct date and time, then reload.',
  );
  expect(formatClockFaultSentence('Hello timestamp skew too large (-900000ms)')).toBe(
    'The clock of this device is wrong by 15 minutes. Set the correct date and time, then reload.',
  );
  const ts = 1_800_000_000_000;
  expect(formatClockFaultSentence(`RUNTIME_CLOCK_AHEAD: env.timestamp=${ts} wall=${ts - 5_000}`)).toBe(
    `This wallet last signed with a clock that was ahead, on ${formatMoment(ts)}. Reload after that time to sign again.`,
  );
  expect(formatClockFaultSentence('RUNTIME_CLOCK_AHEAD: env.timestamp=99999999999999999999')).toBeNull();
  expect(formatClockFaultSentence('ECONNREFUSED')).toBeNull();
});

test('chainSyncText returns one direct sentence for clock faults and already-formatted halts without nesting', () => {
  const skew = chainSyncText({
    state: 'stopped',
    error: 'WS_RELAY_FATAL Hello timestamp skew too large (172800000ms)',
  });
  expect(skew).toBe('The clock of this device is wrong by 2 days. Set the correct date and time, then reload.');
  expect(skew).not.toContain('(');

  const halt = 'This wallet hit an error and stopped before signing anything else.';
  expect(chainSyncText({ state: 'stopped', error: halt })).toBe(halt);
});
