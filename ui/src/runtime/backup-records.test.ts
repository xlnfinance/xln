import { afterAll, beforeEach, expect, test } from 'bun:test';

const stored = new Map<string, string>();
const previous = { storage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), window: Object.getOwnPropertyDescriptor(globalThis, 'window') };
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
afterAll(() => {
  for (const [key, descriptor] of [['localStorage', previous.storage], ['window', previous.window]] as const) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
beforeEach(() => stored.clear());

const TOWER = 'https://tower.example';
const load = async () => ({ ...(await import('./backup-records')), ...(await import('./recovery')) });

test('a configured tower is no backup until its receipt, and a verified file counts immediately', async () => {
  const { latestBackup, recordFileBackup, recordTowerBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  expect(latestBackup('vault')).toBeNull();
  recordTowerBackup('vault', TOWER, 7);
  expect(latestBackup('vault')).toEqual({ at: expect.any(Number), height: 7, source: 'tower' });
  expect(latestBackup('other')).toBeNull();
  recordFileBackup('other', 3);
  expect(latestBackup('other')).toEqual({ at: expect.any(Number), height: 3, source: 'file' });
});

test('a tower this wallet stopped using, and a forgotten wallet, no longer count as backed up', async () => {
  const { forgetBackups, latestBackup, recordFileBackup, recordTowerBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  recordTowerBackup('vault', TOWER, 7);
  saveRecovery('vault', { mode: 'local', towers: [TOWER] });
  expect(latestBackup('vault')).toBeNull();
  recordFileBackup('vault', 5);
  expect(latestBackup('vault')?.height).toBe(5);
  forgetBackups('vault');
  expect(latestBackup('vault')).toBeNull();
});

test('a download request is not a copy, and confirming an older file cannot hide a newer receipt', async () => {
  const { latestBackup, recordFileBackup, saveRecovery } = await load();
  stored.set('xln-ui-backups', JSON.stringify({ vault: { file: { height: 12, at: 1 }, towers: { [TOWER]: { height: 10, at: 2 } } } }));
  expect(latestBackup('vault')).toBeNull();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  recordFileBackup('vault', 7);
  expect(latestBackup('vault')).toEqual({ at: 2, height: 10, source: 'tower' });
  saveRecovery('vault', { mode: 'local', towers: [TOWER] });
  expect(latestBackup('vault')).toEqual({ at: expect.any(Number), height: 7, source: 'file' });
});

test('at the same height the last confirmation determines the source, without exposing the tower address', async () => {
  const { latestBackup, saveRecovery } = await load();
  saveRecovery('vault', { mode: 'tower', towers: [TOWER] });
  for (const at of [1, 3]) {
    const vault = { verifiedFile: { height: 9, at }, towers: { [TOWER]: { height: 9, at: 2 } } };
    stored.set('xln-ui-backups', JSON.stringify({ vault }));
    expect(latestBackup('vault')).toEqual({ height: 9, at: Math.max(at, 2), source: at > 2 ? 'file' : 'tower' });
  }
});
