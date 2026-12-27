import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JFeeQuote } from '@xln/core/node/api/public/runtime-module';
import { Logo } from '../components/Logo';
import { isSpeedUpSnapshotCurrent, sameSpeedUpQuote, type SpeedUpSnapshot } from '../components/PendingBatch';
import { normalizeWalletErrorSentence, reactWalletErrorParts } from '../components/ErrorText';
import { positiveSavingsUsd } from '../runtime/financial/lending-balance';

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
    gasLimit: '1000',
    deadline: null,
  };
  const snap: SpeedUpSnapshot = {
    entityId: '0x11',
    signerId: '0x22',
    nonce: 7,
    quote,
    cost: '0.001 ETH',
    message: 'Allow higher fee?',
  };
  const base = { entityId: '0x11', signerId: '0x22', nonce: 7, replaced: false, refused: false, quote, error: null };
  expect(isSpeedUpSnapshotCurrent(snap, base)).toBe(true);
  expect(sameSpeedUpQuote(quote, { ...quote, ceilingWei: '26' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, ceilingWei: '26' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, attemptId: 'att-2' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, transactionHash: '0xdef' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, suggestedMaxFeeWei: '21' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: { ...quote, suggestedPriorityFeeWei: '3' } })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, nonce: 8 })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, entityId: '0x99' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, signerId: '0x88' })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, replaced: true })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, refused: true })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, quote: null })).toBe(false);
  expect(isSpeedUpSnapshotCurrent(snap, { ...base, error: 'RPC down' })).toBe(false);

  const source = readUi('src/components/PendingBatch.tsx');
  expect(source).not.toContain('window.confirm');
  expect(source).toContain('Remove all');
});

test('positiveSavingsUsd avoids float subtraction and cross-account loan netting', () => {
  const usdOf = (_tokenId: number, amount: bigint): number => Number(amount) / 1_000_000;
  // Zero savings produces exact 0 (never 1e-15).
  expect(positiveSavingsUsd({ accounts: [{ isLeft: true, doc: { lendingBalances: new Map([[1, 0n]]) } }] }, usdOf)).toBe(0);
  // $100 savings on Account A and $80 loan on Account B reports $100 savings (not $20 netted).
  expect(positiveSavingsUsd({
    accounts: [
      { isLeft: true, doc: { lendingBalances: new Map([[1, 100_000_000n]]) } },
      { isLeft: true, doc: { lendingBalances: new Map([[1, -80_000_000n]]) } },
    ],
  }, usdOf)).toBe(100);
  // Respects right-side orientation.
  expect(positiveSavingsUsd({
    accounts: [{ isLeft: false, doc: { lendingBalances: new Map([[1, -25_000_000n]]) } }],
  }, usdOf)).toBe(25);
});

test('React error normalizer maps TIMEOUT: bank facility commitment and rewrites legacy bank/network copy', () => {
  const timeout = reactWalletErrorParts('TIMEOUT: bank facility commitment');
  expect(timeout.sentence).toContain('The hub approved you');
  expect(timeout.sentence).not.toMatch(/\bbank\b/i);
  expect(normalizeWalletErrorSentence('Only a bank can publish rates on the network.')).toBe(
    'Only a hub can publish rates on the Jurisdiction.',
  );
});

test('Home reuses canonical useOtherNetworks and Sovereignty/Desk pass lending claims to ValueBar', () => {
  const home = readUi('src/screens/Home.tsx');
  const sovereignty = readUi('src/screens/Sovereignty.tsx');
  const desk = readUi('src/screens/Desk.tsx');
  expect(home).toContain('useOtherNetworks(wallet)');
  expect(sovereignty).toContain('useBalancePosition(wallet, lending, undefined, EVERYWHERE)');
  expect(desk).toContain('useBalancePosition(wallet, lending, undefined, EVERYWHERE)');
});
