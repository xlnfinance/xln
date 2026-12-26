import { afterAll, beforeEach, expect, test } from 'bun:test';

const stored = new Map<string, string>();
const page = Object.assign(new EventTarget(), { location: { href: 'https://wallet.example/' } });
const before = (['localStorage', 'window'] as const).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
afterAll(() => {
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});
beforeEach(() => stored.clear());

const TOWER = 'https://tower.example';
const NOT_BACKED_UP = { label: 'Not backed up: your balance is on this device only', state: 'none' } as const;
const FIRST = { label: 'The first backup is on its way to your tower', state: 'first' } as const;
const load = async () => ({
  ...(await import('./backup-records')), ...(await import('./backup-state')), ...(await import('./recovery')),
});

test('a new wallet with a tower says that its first backup is on its way, and without a tower that none is made', async () => {
  const { backupStateOf, recordTowerBackup, saveRecovery } = await load();
  expect(backupStateOf('new', 1)).toEqual(NOT_BACKED_UP);
  saveRecovery('new', { mode: 'tower', towers: [TOWER] });
  expect(backupStateOf('new', 1)).toEqual(FIRST);
  recordTowerBackup('new', TOWER, 1, `0x${'ab'.repeat(32)}`);
  expect(backupStateOf('new', 1)).toEqual({ label: 'Backed up just now · Watchtower', state: 'current' });
  expect(backupStateOf('new', 2)).toEqual({ label: 'Last backup just now · Watchtower', state: 'behind' });
  saveRecovery('new', { mode: 'local', towers: [TOWER] });
  expect(backupStateOf('new', 2)).toEqual(NOT_BACKED_UP);
});
