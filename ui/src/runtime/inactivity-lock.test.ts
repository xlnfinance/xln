import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INACTIVITY_LOCK_MAX_MINUTES,
  normalizeInactivityLockMinutes,
  shouldLockForInactivity,
} from './inactivity-lock';

const memoryStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
};

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

test('normalizeInactivityLockMinutes defaults to 0 (never auto-lock) and validates bounds', () => {
  expect(normalizeInactivityLockMinutes(null)).toBe(0);
  expect(normalizeInactivityLockMinutes('')).toBe(0);
  expect(normalizeInactivityLockMinutes(undefined)).toBe(0);
  expect(normalizeInactivityLockMinutes(-5)).toBe(0);
  expect(normalizeInactivityLockMinutes(NaN)).toBe(0);
  expect(normalizeInactivityLockMinutes(1.5)).toBe(0);
  expect(normalizeInactivityLockMinutes('0')).toBe(0);
  expect(normalizeInactivityLockMinutes('15')).toBe(15);
  expect(normalizeInactivityLockMinutes(60)).toBe(60);
  expect(normalizeInactivityLockMinutes(999_999)).toBe(INACTIVITY_LOCK_MAX_MINUTES);
});

test('shouldLockForInactivity never locks when timeout is 0 or invalid', () => {
  const start = 1_000_000;
  const dayLater = start + 86_400_000;
  expect(shouldLockForInactivity(dayLater, start, 0)).toBe(false);
  expect(shouldLockForInactivity(dayLater, start, -1)).toBe(false);
  expect(shouldLockForInactivity(dayLater, start, NaN)).toBe(false);
  expect(shouldLockForInactivity(NaN, start, 5)).toBe(false);
  expect(shouldLockForInactivity(dayLater, NaN, 5)).toBe(false);
});

test('shouldLockForInactivity locks precisely once elapsed time reaches configured minutes', () => {
  const start = 1_000_000;
  expect(shouldLockForInactivity(start + 4 * 60_000 + 59_999, start, 5)).toBe(false);
  expect(shouldLockForInactivity(start + 5 * 60_000, start, 5)).toBe(true);
  expect(shouldLockForInactivity(start + 60 * 60_000, start, 5)).toBe(true);
});

test('persisted screen-lock marker survives lockAll and signed-out flag persists across reloads', async () => {
  const ls = memoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  const {
    clearVaultSignedOut,
    isPersistedUiLocked,
    isVaultSignedOut,
    markVaultSignedOut,
    useApp,
  } = await import('./store');
  const vaultId = '0x' + '11'.repeat(20);
  useApp.getState().setActiveVault(vaultId);
  useApp.getState().setUiLocked(true);
  expect(isPersistedUiLocked(vaultId)).toBe(true);
  // Tab takeover calls lockAll() and must not clear an explicit ScreenLock marker.
  useApp.getState().lockAll();
  expect(useApp.getState().uiLocked).toBe(false);
  expect(isPersistedUiLocked(vaultId)).toBe(true);
  useApp.getState().setUiLocked(false);
  expect(isPersistedUiLocked(vaultId)).toBe(false);

  expect(isVaultSignedOut(vaultId)).toBe(false);
  markVaultSignedOut(vaultId);
  expect(isVaultSignedOut(vaultId)).toBe(true);
  clearVaultSignedOut(vaultId);
  expect(isVaultSignedOut(vaultId)).toBe(false);
});

test('revokeDeviceAccess keeps deviceProtection for passwordless test vaults while marking signed out', async () => {
  const ls = memoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = ls;
  const { isVaultSignedOut, useApp } = await import('./store');
  const vaultId = '0x' + '22'.repeat(20);
  const deviceProtection = {
    version: 1 as const,
    keyId: 'a'.repeat(32),
    iv: 'AAAAAAAAAAAAAAAA',
    ciphertext: 'AQID',
    unlockUntil: null,
  };
  useApp.getState().addVault({
    id: vaultId,
    name: 'Demo #1',
    kind: 'test',
    createdAt: 1,
    deviceProtection,
  });
  await useApp.getState().revokeDeviceAccess(vaultId);
  expect(isVaultSignedOut(vaultId)).toBe(true);
  expect(useApp.getState().vaults.find(v => v.id === vaultId)?.deviceProtection).toEqual(deviceProtection);
});

test('recovery sync and watchtower renewal stay mounted when ScreenLock hides Shell', () => {
  const appSrc = readFileSync(join(import.meta.dir, '../App.tsx'), 'utf8');
  const shellSrc = readFileSync(join(import.meta.dir, '../components/Shell.tsx'), 'utf8');
  expect(shellSrc).not.toContain('useRecoverySync');
  expect(appSrc).toMatch(/if \(uiLocked\) \{\s*return \(\s*<>\s*<RecoverySyncBridge \/>\s*<ScreenLock \/>\s*<\/>\s*\);\s*\}/);
});
