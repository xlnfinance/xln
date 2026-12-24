import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { UnansweredNotice } from './UnansweredNotice';

test('a change that a hub leaves unanswered for two minutes names both causes and the way out of each', () => {
  const sentAt = 1_800_000_000_000;
  const clock = spyOn(Date, 'now');
  type Account = Parameters<typeof UnansweredNotice>[0]['accounts'][number];
  const sent = { counterpartyId: '0x11', label: 'H1', disputed: false, doc: { pendingFrame: { timestamp: sentAt } } };
  const after = (seconds: number, account: object = sent) => {
    clock.mockReturnValue(sentAt + seconds * 1000);
    return renderToStaticMarkup(<MemoryRouter><UnansweredNotice accounts={[account as Account]} /></MemoryRouter>);
  };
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
