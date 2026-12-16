import { expect, test } from 'bun:test';
import { crossBookMarket } from './cross-book';

const source = { jurisdiction: `stack:31338:0x${'11'.repeat(20)}`, tokenId: 2, hubId: `0x${'aa'.repeat(32)}` };
const target = { jurisdiction: `stack:31337:0x${'22'.repeat(20)}`, tokenId: 1, hubId: `0x${'bb'.repeat(32)}` };

test('a reversed Cross market keeps the venue and book owner while reversing the takeable side', () => {
  const forward = crossBookMarket(source, target);
  const reverse = crossBookMarket(target, source);
  expect(forward).toEqual({
    pairId: `cross:${source.jurisdiction}:2/${target.jurisdiction}:1`,
    hubId: target.hubId,
    baseTokenId: 2,
    quoteTokenId: 1,
    sourceIsBase: true,
  });
  expect(reverse).toEqual({ ...forward, sourceIsBase: false });
  const sameToken = crossBookMarket({ ...source, tokenId: 1 }, target);
  expect(sameToken.pairId).toBe(`cross:${target.jurisdiction}:1/${source.jurisdiction}:1`);
  expect(sameToken.sourceIsBase).toBe(false);
  expect(sameToken.hubId).toBe(target.hubId);
});
