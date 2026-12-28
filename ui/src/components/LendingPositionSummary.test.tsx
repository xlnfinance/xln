import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { LendingPositionSummary } from './LendingPositionSummary';
import type { LendingState } from '../runtime/financial/lending';
import { asTokenDecimals } from '../../../core/account/tx/units';
import { asTokenId } from '../../../core/protocol/units';

const hub = `0x${'22'.repeat(32)}`;
const state: LendingState = {
  hubEntityId: hub, requestId: null, requestStatus: null, bankAheadMs: 0, terms: [], facilities: [],
  totalsByToken: [{ tokenId: 1, savingsPrincipalAmount: 100_000_000n, loanPrincipalAmount: 100_000_000n, activePrincipalAmount: 100_000_000n }],
  savings: [{ positionId: 'lend-1111111111111111', hubEntityId: hub, lenderEntityId: `0x${'11'.repeat(32)}`,
    tokenId: 1, principalAmount: 100_000_000n, closeAmount: 101_000_000n, matured: true,
    maturesAt: 1_000, rateExpiresAt: null, interestBps: 100, termId: '1d', status: 'closed', updatedAt: 1_000 }],
  loans: [{ loanId: 'loan-1111111111111111', requestId: 'borrow-1111111111111111', hubEntityId: hub, borrowerEntityId: `0x${'11'.repeat(32)}`,
    tokenId: 1, principalAmount: 100_000_000n, repaymentAmount: 101_000_000n, repaidAmount: 50_000_000n,
    accruedAt: 1_000, accruedInterest: 0n, interestRemainder: 0n, interestBps: 100, termId: '1d',
    dueAt: 86_401_000, openedAt: 1_000, termMs: 86_400_000, lateMs: 0, status: 'repaid' }],
};


const catalog = [
  { tokenId: asTokenId(1), symbol: 'USDC', name: 'Dollar', decimals: asTokenDecimals(6) },
  { tokenId: asTokenId(2), symbol: 'ETH', name: 'Ether', decimals: asTokenDecimals(18) },
];
for (const row of [...state.savings, ...state.loans]) test(`token switch preserves ${'loanId' in row ? 'loan' : 'savings'} units`, () => {
  const render = (selectedTokenId: number) => {
    const props = { row, catalog, selectedTokenId };
    return renderToStaticMarkup(<LendingPositionSummary {...props} />);
  };
  expect(render(1)).toContain('100.00 USDC');
  expect(render(2)).toContain('100.00 USDC');
});

test('unverified token metadata renders exact base units with tokenId instead of 18-decimal scaling', () => {
  const activeLoan = {
    ...state.loans[0]!,
    tokenId: 2,
    principalAmount: 100_000_000n,
    repaymentAmount: 100_000_000n,
    repaidAmount: 0n,
    status: 'active' as const,
  };
  const html = renderToStaticMarkup(<LendingPositionSummary row={activeLoan} catalog={[]} />);
  expect(html).toContain('100000000 base units (Token #2)');
  expect(html).not.toContain('0.0000000001');
  expect(html).not.toContain('?');

  const savingsHtml = renderToStaticMarkup(<LendingPositionSummary row={state.savings[0]!} catalog={[]} />);
  expect(savingsHtml).toContain('100000000 base units (Token #1)');
  expect(savingsHtml).not.toContain('?');

  const verifiedHtml = renderToStaticMarkup(<LendingPositionSummary row={{ ...activeLoan, tokenId: 1 }} catalog={catalog} />);
  expect(verifiedHtml).toContain('100.00 USDC');
  expect(verifiedHtml).toContain('Repaying takes at most 101 USDC');
});
