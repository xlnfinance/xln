import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DisputeInProgress } from './DisputeInProgress';

const signerId = `0x${'a1'.repeat(20)}`;
const other = `0x${'b2'.repeat(20)}`;
const render = (threshold: bigint, shares: Record<string, bigint>) =>
  renderToStaticMarkup(<DisputeInProgress board={{ threshold, shares }} signerId={signerId} />);

test('a director who cannot act on a dispute alone is told to call the others', () => {
  expect(render(2n, { [signerId]: 1n, [other]: 1n })).toContain('Ask the other directors to open their wallets before the deadline');
  for (const alone of [render(1n, { [signerId]: 1n }), render(1n, { [signerId]: 1n, [other]: 1n })]) {
    expect(alone).toContain('Dispute in progress in the Jurisdiction');
    expect(alone).not.toContain('directors');
  }
});
