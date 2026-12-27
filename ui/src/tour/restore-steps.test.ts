import { expect, test } from 'bun:test';
import type { AccountView } from '../runtime/views';
import { prepareDom } from '../testing/dom';
import { wallet } from '../testing/wallet';
import { RESTORE_STEPS } from './restore-steps';
import type { TourContext } from './step';
import { cameBack, noteOf } from './wallet-note';

prepareDom();

const step = (id: string) => RESTORE_STEPS.find(entry => entry.id === id)!;
const account = (height: number, root: string) =>
  ({ counterpartyId: 'hub', doc: { currentHeight: height, currentFrame: { accountStateRoot: root } } }) as unknown as AccountView;
const holding = (height: number, root: string, reserve = 7n) => wallet({
  accounts: [account(height, root)], reserves: [{ tokenId: 1, amount: reserve, pending: 0n, jurisdiction: 'Testnet' }],
});
const vault = { id: 'v', name: 'Main', kind: 'mnemonic' as const, createdAt: 1 };
const note = noteOf(holding(5, '0xaa'), vault, 'https://tower.example');
const open = { kind: 'mnemonic' as const, towers: 1, backsUp: true, safeAt: 'https://tower.example', hasFile: false };
const screen = (fields: Record<string, string>, changes: Partial<TourContext> = {}): TourContext => ({
  wallet: wallet(), pathname: '/settings', openingHub: false, events: [], before: 0n, gas: 0n, vault: open, note: undefined, passed: () => true,
  dom: { has: id => id in fields, value: id => fields[id] ?? '', text: id => fields[id] ?? '', expanded: () => false, pressed: () => false, ready: () => true },
  ...changes,
});

test('the tutorial leads to Forget only after a confirmed copy and the word of the person', () => {
  const { hurdle } = step('wipe');
  expect(hurdle!(screen({}))).toBe('');
  expect(hurdle!(screen({}, { vault: { ...open, safeAt: undefined } }))).toContain('Do not delete anything yet');
  expect(hurdle!(screen({}, { passed: () => false }))).toContain('Do not delete anything yet');
  expect(step('wipe').done!(screen({}))).toBe(false);
  expect(step('wipe').done!(screen({}, { vault: null }))).toBe(false);
  expect(step('wipe').done!(screen({}, { vault: null, wallet: wallet({ frame: null }) }))).toBe(true);
});

test('a restored wallet passes only with every Account at the same or a later signed state and the same Reserve', () => {
  expect(cameBack(note, holding(5, '0xaa'))).toBe(true);
  expect(cameBack(note, holding(6, '0xbb'))).toBe(true);
  expect(cameBack(note, holding(5, '0xbb'))).toBe(false);
  expect(cameBack(note, holding(4, '0xaa'))).toBe(false);
  expect(cameBack(note, holding(5, '0xaa', 6n))).toBe(false);
  expect(cameBack(note, wallet())).toBe(false);
});

test('at the entrance every field is asked for in turn, with the watchtower that has the copy', () => {
  const target = (fields: Record<string, string>) => step('restore').guide(screen(fields, { vault: null, note })).target;
  expect(target({ 'gate-advanced': '' })).toBe('gate-advanced');
  expect(target({ 'gate-advanced': '', 'gate-restore': '' })).toBe('gate-restore');
  expect(target({ 'gate-phrase': '' })).toBe('gate-phrase');
  expect(target({ 'gate-phrase': 'words', 'restore-from-tower': '' })).toBe('restore-from-tower');
  expect(target({ 'gate-phrase': 'words', 'restore-tower-url': 'https://other.example' })).toBe('restore-tower-url');
  expect(target({ 'gate-phrase': 'words', 'restore-tower-url': 'https://tower.example' })).toBe('gate-submit');
  expect(target({ 'gate-name': '' })).toBe('gate-by-words');
  expect(target({ 'wallet-password': '' })).toBe('wallet-password');
});

test('a forgotten wallet keeps its place at the entrance until it is back', async () => {
  const { useApp } = await import('../runtime/store');
  const progress = await import('./progress');
  const { tutorialOf } = await import('./tutorials');
  const basic = tutorialOf('basic');
  const place = () => progress.useTour.getState().wallets['v'];
  const before = useApp.getState();
  try {
    useApp.setState({ activeVaultId: 'v', vaults: [vault] });
    progress.openTourStep(basic, 'wipe');
    progress.keepTourNote(note);
    useApp.setState({ activeVaultId: null, vaults: [] });
    progress.leaveTourStep(basic, 'wipe', true);
    expect(place()).toMatchObject({ note, places: { basic: { step: 'restore' } } });
    useApp.setState({ activeVaultId: 'v', vaults: [vault] });
    progress.leaveTourStep(basic, 'restore', true);
    expect(place()!.note).toBeUndefined();
  } finally {
    useApp.setState({ activeVaultId: before.activeVaultId, vaults: before.vaults });
  }
});
