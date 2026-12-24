import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { UnansweredNotice } from './UnansweredNotice';

type Account = Parameters<typeof UnansweredNotice>[0]['accounts'][number];
const sentAt = 1_800_000_000_000;
const sent = { counterpartyId: '0x11', label: 'H1', disputed: false, frameHeight: 3, doc: { pendingFrame: { timestamp: sentAt } } };
const clockAnd = () => {
  const clock = spyOn(Date, 'now');
  const after = (seconds: number, ...accounts: object[]) => {
    clock.mockReturnValue(sentAt + seconds * 1000);
    return renderToStaticMarkup(
      <MemoryRouter><UnansweredNotice accounts={(accounts.length ? accounts : [sent]) as Account[]} /></MemoryRouter>,
    );
  };
  return { clock, after };
};

test('a change that a hub leaves unanswered for two minutes names both causes and the way out of each', () => {
  const { clock, after } = clockAnd();
  try {
    expect(after(119)).toBe('');
    const notice = after(121);
    for (const part of [
      'H1 has not confirmed your last change.', 'If H1 is offline', 'another device', 'Load a newer state', 'Take the money out',
    ]) expect(notice).toContain(part);
    expect(after(121, { ...sent, doc: {} })).toBe('');
    // A dispute has its own notice and its own clock.
    expect(after(121, { ...sent, disputed: true })).toBe('');
  } finally {
    clock.mockRestore();
  }
});

test('an account that no hub opened says in seconds that the keys may have an earlier one, and offers the backup', () => {
  const { clock, after } = clockAnd();
  const first = { ...sent, frameHeight: 0 };
  try {
    expect(after(19, first)).toBe('');
    const notice = after(21, first, { ...first, counterpartyId: '0x22', label: 'H2' });
    expect(notice.match(/<p>/g)).toHaveLength(1);
    for (const part of ['H1 and H2 have not opened your account yet.', 'If you used these keys before', 'Load a backup']) {
      expect(notice).toContain(part);
    }
    // No balance was signed yet, so there is none to call safe and none to take out.
    expect(notice).not.toContain('balance that it confirmed');
    expect(notice).not.toContain('Take the money out');
  } finally {
    clock.mockRestore();
  }
});
