import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyRuntimeRecoveryDiscoveryFailure, recoveryFailureErrorText } from '@xln/core/node/storage/recovery/discovery/failures';
import { finalizeHostedBoot, rollbackFailedBoot } from './boot-transaction';
import { commitEncryptedPasswordVault, savePasswordVault } from '../../../frontend/src/lib/security/passwordVault';
import { activeTowers, assertBackupTowerReceipt, readRecovery, saveRecovery } from './recovery';
import { recoveryDiscoveryError } from './recovery-failure';

function explain(...messages: string[]): string {
  const failures = messages.map(message => classifyRuntimeRecoveryDiscoveryFailure({
    source: 'tower', sourceLabel: 'https://xln.finance', message,
  }));
  return recoveryDiscoveryError({ failures, errors: failures.filter(f => f.category !== 'ExpectedEmpty').map(recoveryFailureErrorText) }).message;
}

test('a tower outage does not blame the BrainVault credentials', () => {
  // Transport failures arrive coded from the fetch/socket call site.
  for (const failure of [
    'HTTP_503', 'RECOVERY_TOWER_UNREACHABLE: Failed to fetch', 'RECOVERY_TOWER_UNREACHABLE: Load failed',
    'RECOVERY_REQUEST_TIMEOUT: target=0x01',
  ]) {
    expect(explain(failure)).toStartWith('The recovery service is unavailable.');
    expect(explain(failure)).toContain(failure);
  }
});

test('only expected-empty answers establish that no copy was found', () => {
  const missing = explain('TOWER_BUNDLE_NOT_FOUND');
  expect(missing).toStartWith('This tower has no backup for exactly these keys.');
  expect(missing).toContain('passphrase and level');
  expect(explain('TOWER_BUNDLE_NOT_FOUND', 'HTTP_503')).toStartWith('The recovery service is unavailable.');
});

test('source-supplied transport words never downgrade contradicting evidence', () => {
  expect(explain('RECOVERY_BUNDLE_TRUSTED_RUNTIME_ID_MISMATCH:derived=0x01:encrypted=network'))
    .toStartWith('The backup could not be verified.');
  expect(explain('Failed to fetch')).toStartWith('The backup could not be verified.');
});

test('invalid evidence takes precedence over a retryable outage', () => {
  const message = explain('HTTP_503', 'RECOVERY_RUNTIME_ID_MISMATCH');
  expect(message).toStartWith('The backup could not be verified.');
  expect(message).toContain('RECOVERY_RUNTIME_ID_MISMATCH');
});

test('missing discovery evidence is never reported as a missing backup', () => {
  expect(explain()).toBe('The backup could not be verified. No recovery data was applied.');
});

test('saved vault unlock fails closed on evicted local state and failed creation rolls back vault/password state', () => {
  const hostedSource = readFileSync(join(import.meta.dir, 'hosted.ts'), 'utf8');
  const gateSource = readFileSync(join(import.meta.dir, '../screens/Gate.tsx'), 'utf8');
  const passwordEntrySource = readFileSync(join(import.meta.dir, '../components/PasswordEntry.tsx'), 'utf8');

  const bootTxSource = readFileSync(join(import.meta.dir, 'boot-transaction.ts'), 'utf8');

  const passwordVaultSource = readFileSync(
    join(import.meta.dir, '../../../frontend/src/lib/security/passwordVault.ts'),
    'utf8',
  );

  expect(hostedSource).toContain('if (options.requireExistingLocalState && !options.recovery && !freshTestnet)');
  expect(hostedSource).toContain('const freshTestnet = await startsEmpty(options.vaultId, () => stack);');
  expect(hostedSource).toContain("WALLET_LOCAL_STATE_MISSING: Local wallet state was cleared on this browser.");
  expect(hostedSource).toContain('await finalizeHostedBoot({');
  expect(hostedSource).toContain("isSessionOwned: () => getEmbeddedEnv() === env && useApp.getState().adapterStatus === 'connected',");
  expect(hostedSource).toContain("if (finalized === 'ownership_lost') {");
  expect(hostedSource).toContain('if (ownershipLostAtFinalize) throw error;');
  expect(hostedSource).toContain('await rollbackFailedBoot({');
  expect(hostedSource).toContain('clearSignerKeys: () => peekXLN()?.clearSignerKeys(seed),');
  expect(hostedSource).toContain('removeVault: () => useApp.getState().removeVault(options.vaultId, { preservePasswordVault: true }),');
  expect(bootTxSource).toContain('if (params.afterOpen) {');
  expect(bootTxSource).toContain('(rollback failed:');
  expect(gateSource).toContain('requireExistingLocalState: true,');
  expect(gateSource).toContain("persistPassword: 'after-open' as const");
  expect(passwordEntrySource).toContain("persistPassword === 'after-open'");
  expect(passwordEntrySource).toContain('await savePasswordVault(id, seed, secret, isSessionOwned);');
  expect(passwordEntrySource).toContain('PASSWORD_VAULT_SAVE_SKIPPED');
  expect(gateSource).toContain('afterOpen: async isSessionOwned => {\n          const encrypted = await encryptedVaultPromise;\n          commitEncryptedPasswordVault(vaultId, encrypted, isSessionOwned);');
  expect(gateSource).toContain("openError.message.startsWith('WALLET_OPEN_IN_OTHER_TAB')");
  expect(gateSource).toContain('setPasswordEntry(null);');
  expect(passwordVaultSource).toContain("if (canCommit && !canCommit()) throw new Error('WALLET_OPEN_IN_OTHER_TAB');");
  const importPhraseSlice = gateSource.slice(gateSource.indexOf('const importPhrase ='));
  expect(importPhraseSlice).toContain('if (!(await towerAnswers(signal))) return;');
  expect(importPhraseSlice).toContain('...(afterOpen ? { afterOpen } : {})');
});

test('React blind backup tower receipt rejects missing, stale-height, or mismatched-hash receipts', () => {
  const hash = `0x${'ab'.repeat(32)}`;
  expect(() => assertBackupTowerReceipt(undefined, { height: 10, bundleHash: hash })).toThrow('TOWER_RECEIPT_MISSING');
  expect(() => assertBackupTowerReceipt({ height: 9, bundleHash: hash }, { height: 10, bundleHash: hash })).toThrow(
    'TOWER_RECEIPT_HEIGHT_MISMATCH',
  );
  expect(() => assertBackupTowerReceipt({ height: '10', bundleHash: hash }, { height: 10, bundleHash: hash })).toThrow(
    'TOWER_RECEIPT_HEIGHT_MISMATCH',
  );
  expect(() =>
    assertBackupTowerReceipt({ height: 10, bundleHash: [hash] }, { height: 10, bundleHash: hash }),
  ).toThrow('TOWER_RECEIPT_HASH_MISMATCH');
  expect(() =>
    assertBackupTowerReceipt({ height: 10, bundleHash: `0x${'cd'.repeat(32)}` }, { height: 10, bundleHash: hash }),
  ).toThrow('TOWER_RECEIPT_HASH_MISMATCH');
  expect(assertBackupTowerReceipt({ height: 10, bundleHash: hash.toUpperCase() }, { height: 10, bundleHash: hash })).toEqual({
    height: 10,
    bundleHash: hash.toUpperCase(),
  } as never);
});

test('finalizeHostedBoot commits only after afterOpen when session remains owned', async () => {
  const events: string[] = [];
  const outcome = await finalizeHostedBoot({
    afterOpen: async () => {
      events.push('afterOpen');
    },
    isSessionOwned: () => {
      events.push('checkOwned');
      return true;
    },
    commitSession: () => events.push('commitSession'),
    clearSignerKeys: () => events.push('clearSignerKeys'),
    lockAll: () => events.push('lockAll'),
  });
  expect(outcome).toBe('committed');
  expect(events).toEqual(['afterOpen', 'checkOwned', 'commitSession']);
});

test('finalizeHostedBoot discards mnemonic and locks session if ownership is lost during afterOpen', async () => {
  const events: string[] = [];
  let owned = true;
  const outcome = await finalizeHostedBoot({
    afterOpen: async () => {
      owned = false;
      events.push('afterOpen-tab-takeover');
    },
    isSessionOwned: () => owned,
    commitSession: () => events.push('commitSession'),
    clearSignerKeys: () => events.push('clearSignerKeys'),
    lockAll: () => events.push('lockAll'),
  });
  expect(outcome).toBe('ownership_lost');
  expect(events).toEqual(['afterOpen-tab-takeover', 'clearSignerKeys', 'lockAll']);
});

test('rollbackFailedBoot cleans keys and vault in order and surfaces lock or removal errors without hiding cause', async () => {
  const events: string[] = [];
  await expect(
    rollbackFailedBoot({
      createdNewVault: true,
      error: new Error('SAVE_FAILED'),
      lockRuntime: async () => {
        events.push('lockRuntime');
        throw new Error('LOCK_STUCK');
      },
      clearSignerKeys: () => events.push('clearSignerKeys'),
      removeVault: async () => {
        events.push('removeVault');
        throw new Error('STORAGE_READONLY');
      },
    }),
  ).rejects.toThrow('SAVE_FAILED (rollback failed: runtime lock: LOCK_STUCK; vault removal: STORAGE_READONLY)');
  expect(events).toEqual(['lockRuntime', 'clearSignerKeys', 'removeVault']);
});

test('finalizeHostedBoot returns ownership_lost without propagating when afterOpen fails after takeover', async () => {
  const events: string[] = [];
  let owned = true;
  const outcome = await finalizeHostedBoot({
    afterOpen: async () => {
      owned = false;
      events.push('afterOpen-reject');
      throw new Error('WRITE_ABORTED');
    },
    isSessionOwned: () => owned,
    commitSession: () => events.push('commitSession'),
    clearSignerKeys: () => events.push('clearSignerKeys'),
    lockAll: () => events.push('lockAll'),
  });
  expect(outcome).toBe('ownership_lost');
  expect(events).toEqual(['afterOpen-reject', 'clearSignerKeys', 'lockAll']);
});

test('finalizeHostedBoot rethrows afterOpen error for rollbackFailedBoot while session stays owned', async () => {
  const events: string[] = [];
  await expect(
    finalizeHostedBoot({
      afterOpen: async () => {
        events.push('afterOpen-fail');
        throw new Error('QUOTA_EXCEEDED');
      },
      isSessionOwned: () => true,
      commitSession: () => events.push('commitSession'),
      clearSignerKeys: () => events.push('clearSignerKeys'),
      lockAll: () => events.push('lockAll'),
    }),
  ).rejects.toThrow('QUOTA_EXCEEDED');
  expect(events).toEqual(['afterOpen-fail']);
});

test('savePasswordVault fails closed when session ownership is lost before localStorage write', async () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const backing = new Map<string, string>();
  let setCalls = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        setCalls += 1;
        backing.set(key, value);
      },
      removeItem: (key: string) => backing.delete(key),
    },
  });
  try {
    await expect(
      savePasswordVault('demo-vault', 'test seed phrase', 'pw', () => false),
    ).rejects.toThrow('WALLET_OPEN_IN_OTHER_TAB');
    expect(() => commitEncryptedPasswordVault('demo-vault', 'cipher', () => false)).toThrow(
      'WALLET_OPEN_IN_OTHER_TAB',
    );
    expect(setCalls).toBe(0);
    expect(backing.size).toBe(0);
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('"This device only" keeps the tower list but claims no tower protection', () => {
  const stored = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) },
  });
  try {
    const towers = ['https://tower.example'];
    saveRecovery('vault', { mode: 'tower', towers });
    expect(activeTowers('vault')).toEqual(towers);
    saveRecovery('vault', { mode: 'local', towers });
    expect(readRecovery('vault').towers).toEqual(towers);
    expect(activeTowers('vault')).toEqual([]);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
