import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { Logo } from '../components/Logo';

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

test('PendingBatch avoids window.confirm and labels draft clear as Remove all', () => {
  const source = readUi('src/components/PendingBatch.tsx');
  expect(source).not.toContain('window.confirm');
  expect(source).toContain('data-testid="batch-speedup-confirm"');
  expect(source).toContain('Remove all');
});

test('LendingRepay disables repayment when account is disputed', () => {
  const source = readUi('src/components/LendingRepay.tsx');
  expect(source).toContain('const disputed = Boolean(account?.disputed);');
  expect(source).toContain('data-testid="lending-repay-disputed"');
});

test('Lending uses Hub terminology, Your savings, Finished section, and All customers heading', () => {
  const source = readUi('src/screens/Lending.tsx');
  expect(source).toContain('Your savings');
  expect(source).toContain('data-testid="lending-finished-savings"');
  expect(source).toContain('All customers of ${hub.label}');
  expect(source).not.toContain('Your offers');
  expect(source).not.toContain('Money at ${hub.label}');
});

test('Shell and Palette expose Graph 3D on desktop', () => {
  const shell = readUi('src/components/Shell.tsx');
  const palette = readUi('src/components/Palette.tsx');
  expect(shell).toContain("place('/graph3d', 'nav.graph3d', 'graph')");
  expect(palette).toContain("id: 'graph3d'");
});

test('Sovereignty and Desk include savings via walletPositionUsd', () => {
  const sovereignty = readUi('src/screens/Sovereignty.tsx');
  const desk = readUi('src/screens/Desk.tsx');
  expect(sovereignty).toContain('walletPositionUsd(wallet, usdOf)');
  expect(desk).toContain('walletPositionUsd(wallet, usdOf)');
  expect(desk).toContain('>Can send</div>');
  expect(desk).toContain('>Can receive</div>');
  expect(desk).toContain('>Direct balances (MML)</div>');
  expect(desk).toContain('>Routing fees</div>');
});
