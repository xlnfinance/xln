import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardQuorumDonut } from './BoardQuorumDonut';

test('BoardQuorumDonut renders 12-o-clock majority ring and member shares', () => {
  const html = renderToStaticMarkup(
    <BoardQuorumDonut
      directors={[
        { address: '0x1111111111111111111111111111111111111111', weight: '2' },
        { address: '0x2222222222222222222222222222222222222222', weight: '1' },
      ]}
      thresholdText="2"
    />,
  );
  expect(html).toContain('formation-board-donut');
  expect(html).toContain('2 / 3');
  expect(html).toContain('67% quorum');
  expect(html).toContain('quorum-majority-arc');
  expect(html).toContain('You');
  expect(html).toContain('0x2222…2222');
  expect(html).not.toContain('MacBook');
});
