import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { BoardQuorumDonut } from './BoardQuorumDonut';
import { boardWeights } from './board-weights';
import { parseBoardDraft } from '../../runtime/financial/boardroom-view';

test('the board preview tolerates unfinished votes without accepting them on a signed board', () => {
  const directors = [' 2 ', '', '0', '-3', '1.', '3'].map((weight, index) => ({
    address: '0x' + String(index + 1).repeat(40), weight,
  }));
  expect(boardWeights(directors)).toEqual({ weights: [2n, 0n, 0n, 0n, 0n, 3n], total: 5n });
  expect(renderToStaticMarkup(<BoardQuorumDonut directors={directors} thresholdText="3" />)).toContain('3 / 5');
  expect(() => parseBoardDraft(directors, '3')).toThrow(/Voting weight/);
});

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
