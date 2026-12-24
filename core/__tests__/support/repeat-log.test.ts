import { expect, test } from 'bun:test';
import { createRepeatFilter } from '../../support/repeat-log';

test('1,000 equal failures give one line and one count, and every change gives a line', () => {
  let now = 0;
  const filter = createRepeatFilter(() => now);
  const lines: number[] = [];
  const fail = (value: string, key = 'gateway') => {
    const repeated = filter.next(key, value);
    if (repeated !== null) lines.push(repeated);
  };
  for (let i = 0; i < 1_000; i++, now += 3_700) fail('offline');
  expect(lines).toEqual([0, 972]);
  fail('refused');
  fail('refused', 'other');
  fail('refused');
  expect(lines).toEqual([0, 972, 0, 0]);
  // What was well in between is news when it fails again.
  filter.clear('gateway');
  fail('refused');
  expect(lines).toHaveLength(5);
});
