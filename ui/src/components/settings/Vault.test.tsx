import { afterAll, beforeEach, expect, test } from 'bun:test';
import { recordFileBackup, recordTowerBackup } from '../../runtime/backup-records';
import { saveRecovery } from '../../runtime/recovery';
import { forgetBackupWarning } from './Vault';

const stored = new Map<string, string>();
const previous = {
  storage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
};
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: Object.assign(new EventTarget(), { location: { href: '' } }),
});
afterAll(() => {
  for (const [key, descriptor] of [['localStorage', previous.storage], ['window', previous.window]] as const) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
beforeEach(() => stored.clear());

const TOWER = 'https://tower.example';
const HASH = `0x${'cd'.repeat(32)}`;

test('forgetBackupWarning warns when no tower and no verified backup file exist', () => {
  const warning = forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 5);
  expect(warning).toContain('No verified backup exists for frame #5');
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 0)).toBeNull();
  expect(forgetBackupWarning({ id: 'v1', kind: 'remote' }, 5)).toBeNull();
  expect(forgetBackupWarning({ id: 'v1', kind: 'sandbox' }, 5)).toBeNull();
});

test('forgetBackupWarning accepts verified files and active towers at or above currentHeight', () => {
  recordFileBackup('v1', 4);
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 5)).toContain('frame #4');
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 5)).toContain('frame #5');
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 4)).toBeNull();

  stored.clear();
  saveRecovery('v1', { mode: 'tower', towers: [TOWER] });
  recordTowerBackup('v1', TOWER, 6, HASH);
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 6)).toBeNull();
  expect(forgetBackupWarning({ id: 'v1', kind: 'mnemonic' }, 7)).toContain('frame #6');
});
