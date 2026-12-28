import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JFeeQuote } from '@xln/core/node/api/public/runtime-module';
import { Logo } from '../components/Logo';
import {
  assertSpeedUpBatchStillCurrent,
  isSpeedUpSnapshotCurrent,
  sameSpeedUpQuote,
  type SpeedUpSnapshot,
} from '../components/PendingBatch';
import { normalizeWalletErrorSentence, reactWalletErrorParts } from '../components/ErrorText';
import { positiveSavingsUsd, walletLendingClaims, walletPositionUsd } from '../runtime/financial/lending-balance';

const UI_ROOT = resolve(import.meta.dir, '../..');
const readUi = (rel: string): string => readFileSync(resolve(UI_ROOT, rel), 'utf8');

test('Logo renders thin-line triangle with TWO inner horizontal lines at small (<24px) and standard sizes', () => {
  for (const size of [16, 20, 24, 32]) {
    const html = renderToStaticMarkup(<Logo size={size} />);
    expect(html).toContain('M50 8 97 90H3ZM33.4 37H66.6M18.5 63H81.5');
    expect(html).toContain('fill="none"');
    expect(html).toContain('stroke="currentColor"');
  }
  const iconSvg = readUi('public/icon.svg');
  expect(iconSvg).toContain('M50 8 97 90H3ZM33.4 37H66.6M18.5 63H81.5');
  expect(iconSvg).toContain('fill="none"');
});

test('PendingBatch speed-up snapshot rejects stale quotes, batch/signer/entity switches, errors, and replaced/refused batches', () => {
  const quote: JFeeQuote = {
    attemptId: 'att-1',
    transactionHash: '0xabc',
    currentMaxFeeWei: '10',
    currentPriorityFeeWei: '1',
    suggestedMaxFeeWei: '20',
    suggestedPriorityFeeWei: '2',
    ceilingWei: '25',
    ceilingFeeWei: '25000',
    deadline: null,
    remainingMs: null,
  };
  const snap: SpeedUpSnapshot = {
    entityId: '0x11',
    signerId: '0x22',
    nonce: 7,
    batchHash: '0xbatch1',
    quote,
    cost: '0.001 ETH',
    message: 'Allow higher fee?',
  };
  const base = { entityId: '0x11', signerId: '0x22', nonce: 7, batchHash: '0xbatch1', replaced: false, refused: false, quote, error: null };
  expect(isSpeedUpSnapshotCurrent(snap, base)).toBe(true);
  expect(sameSpeedUpQuote(quote, { ...quote, ceilingWei: '26' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, ceilingWei: '26' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, attemptId: 'att-2' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, transactionHash: '0xdef' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, suggestedMaxFeeWei: '21' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, suggestedPriorityFeeWei: '3' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, nonce: 8 })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, batchHash: '0xbatch2' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, entityId: '0x99' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, signerId: '0x88' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, replaced: true })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, refused: true })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: null })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, error: 'RPC down' })).toBe(false);

  // Async TOCTOU guard after authorize-evm-fees (including same-nonce batch replacement).
  const liveBatch = { entityNonce: 7, batchHash: '0xbatch1' };
  expect(() => assertSpeedUpBatchStillCurrent(snap, { activeEntityId: '0x11', sentBatch: liveBatch })).not.toThrow();
  expect(() => assertSpeedUpBatchStillCurrent(snap, { activeEntityId: '0x99', sentBatch: liveBatch })).toThrow();
  expect(() => assertSpeedUpBatchStillCurrent(snap, { activeEntityId: '0x11', sentBatch: null })).toThrow();
  expect(() => assertSpeedUpBatchStillCurrent(snap, { activeEntityId: '0x11', sentBatch: { entityNonce: 8, batchHash: '0xbatch1' } })).toThrow();
  expect(() => assertSpeedUpBatchStillCurrent(snap, { activeEntityId: '0x11', sentBatch: { entityNonce: 7, batchHash: '0xbatch2' } })).toThrow();
  expect(() => assertSpeedUpBatchStillCurrent(snap, {
    activeEntityId: '0x11',
    sentBatch: { entityNonce: 7, batchHash: '0xbatch1', terminalFailure: { message: 'REPLACED', failedAt: 1 } },
  })).toThrow();
});

test('PendingBatch keeps zero hooks after early return (Rules of Hooks across null -> draft -> sent -> null)', () => {
  const source = readUi('src/components/PendingBatch.tsx');
  const earlyReturn = source.indexOf('if (!mode || !state) return confirmed;');
  expect(earlyReturn).toBeGreaterThan(0);
  const afterReturn = source.slice(earlyReturn);
  expect(afterReturn).not.toMatch(/\buse(Effect|State|Ref|Memo|Callback|LayoutEffect)\s*\(/);
  expect(source).not.toContain('window.confirm');
  expect(source).toContain('Remove all');
  expect(source).toContain('expectedAdapter: capturedAdapter');
});

test('walletPositionUsd and positiveSavingsUsd avoid cross-account netting (invariant: savings <= unsecured)', () => {
  const usdOf = (_tokenId: number, amount: bigint): number => Number(amount) / 1_000_000;
  // Zero savings produces exact 0 (never 1e-15).
  expect(positiveSavingsUsd({ accounts: [{ isLeft: true, doc: { lendingBalances: new Map([[1, 0n]]) } }] }, usdOf)).toBe(0);
  // Counterexample: $100 savings at Hub 1 and $80 loan at Hub 2 of the same token.
  const wallet = {
    usd: { net: 0, owed: 0, risk: 0 },
    accounts: [
      { isLeft: true, doc: { lendingBalances: new Map([[1, 100_000_000n]]) } },
      { isLeft: true, doc: { lendingBalances: new Map([[1, -80_000_000n]]) } },
    ],
  };
  expect(walletLendingClaims(wallet)).toEqual([[1, 100_000_000n], [1, -80_000_000n]]);
  const pos = walletPositionUsd(wallet, usdOf);
  const savings = positiveSavingsUsd(wallet, usdOf);
  expect(pos).toEqual({ net: 20, owed: 80, unsecured: 100 });
  expect(savings).toBe(100);
  expect(savings).toBeLessThanOrEqual(pos.unsecured);
  // Exact bigint net aggregation matches Home (+100 - 79.995 = 20.005, never rounded per-Account before subtracting).
  const fractional = {
    usd: { net: 0, owed: 0, risk: 0 },
    accounts: [
      { isLeft: true, doc: { lendingBalances: new Map([[1, 100_000_000n]]) } },
      { isLeft: true, doc: { lendingBalances: new Map([[1, -79_995_000n]]) } },
    ],
  };
  expect(walletPositionUsd(fractional, usdOf).net).toBe(20.005);
  // Respects right-side orientation.
  expect(positiveSavingsUsd({
    accounts: [{ isLeft: false, doc: { lendingBalances: new Map([[1, -25_000_000n]]) } }],
  }, usdOf)).toBe(25);
});

test('React error normalizer maps TIMEOUT: bank facility commitment and rewrites bank/network copy', () => {
  const timeout = reactWalletErrorParts('TIMEOUT: bank facility commitment');
  expect(timeout.sentence).toContain('The hub approved you');
  expect(timeout.sentence).not.toMatch(/\bbank\b/i);
  const meta = reactWalletErrorParts('LENDING_TOKEN_METADATA_REQUIRED');
  expect(meta.sentence).toContain('The Jurisdiction has not confirmed');
  expect(meta.sentence).not.toMatch(/\bnetwork\b/i);
  expect(normalizeWalletErrorSentence('Only a bank can publish rates on the network.')).toBe(
    'Only a hub can publish rates on the Jurisdiction.',
  );
});

test('Lending, Home, Sovereignty, Desk, Shell, and Palette preserve Wave B requirements', () => {
  const home = readUi('src/screens/Home.tsx');
  const sovereignty = readUi('src/screens/Sovereignty.tsx');
  const desk = readUi('src/screens/Desk.tsx');
  const lending = readUi('src/screens/Lending.tsx');
  const repay = readUi('src/components/LendingRepay.tsx');
  const shell = readUi('src/components/Shell.tsx');
  const palette = readUi('src/components/Palette.tsx');

  expect(home).toContain('useWallet(entityId)');
  expect(home).not.toContain('home-jurisdiction-chips');
  expect(sovereignty).toContain('useBalancePosition(wallet, lending, undefined, EVERYWHERE)');
  expect(desk).toContain('useBalancePosition(wallet, lending, undefined, EVERYWHERE)');
  expect(desk).toContain('>Can send</div>');
  expect(desk).toContain('>Can receive</div>');
  expect(desk).toContain('>Direct balances (MML)</div>');
  expect(desk).toContain('>Routing fees</div>');
  expect(lending).toContain('Your savings');
  expect(lending).toContain('data-testid="lending-finished-savings"');
  expect(lending).toContain('All customers of ${hub.label}');
  expect(repay).toContain('const disputed = Boolean(account?.disputed);');
  expect(repay).toContain('data-testid="lending-repay-disputed"');
  expect(shell).toContain("place('/graph3d', 'nav.graph3d', 'graph')");
  expect(palette).toContain("id: 'graph3d'");
});
