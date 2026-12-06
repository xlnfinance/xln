import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyRuntimeRecoveryDiscoveryFailure, recoveryFailureErrorText } from '@xln/core/node/storage/recovery/discovery/failures';
import { assertBackupTowerReceipt } from './recovery';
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
  expect(explain('TOWER_BUNDLE_NOT_FOUND')).toBe('No verified backup could be restored.');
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
  const root = process.cwd();
  const hostedSource = readFileSync(join(root, 'ui/src/runtime/hosted.ts'), 'utf8');
  const gateSource = readFileSync(join(root, 'ui/src/screens/Gate.tsx'), 'utf8');
  const passwordEntrySource = readFileSync(join(root, 'ui/src/components/PasswordEntry.tsx'), 'utf8');

  expect(hostedSource).toContain('if (options.requireExistingLocalState && !options.recovery && !stack?.preflight?.resetPerformed)');
  expect(hostedSource).toContain("WALLET_LOCAL_STATE_MISSING: Local wallet state was cleared on this browser.");
  expect(hostedSource).toContain('if (createdNewVault) {');
  expect(hostedSource).toContain(
    'await useApp.getState().removeVault(options.vaultId, { preservePasswordVault: true }).catch(() => undefined);',
  );
  expect(gateSource).toContain('requireExistingLocalState: true,');
  expect(gateSource).toContain("(await getXLN()).clearSignerKeys(result.mnemonic);");
  expect(gateSource).toContain('persistPassword: \'after-open\' as const');
  expect(passwordEntrySource).toContain("persistPassword === 'after-open'");
  expect(passwordEntrySource).toContain('await getXLN().then(xln => xln.clearSignerKeys(seed)).catch(() => undefined);');
  expect(passwordEntrySource).toContain('await savePasswordVault(id, seed, secret);');
  expect(gateSource.indexOf('await bootHostedVault(result.mnemonic')).toBeLessThan(
    gateSource.indexOf('await savePasswordVault(vaultId, result.mnemonic, secret)'),
  );
  const afterOpenSlice = passwordEntrySource.slice(passwordEntrySource.indexOf("persistPassword === 'after-open'"));
  expect(afterOpenSlice.indexOf('try {')).toBeGreaterThan(-1);
  expect(afterOpenSlice.indexOf('try {')).toBeLessThan(afterOpenSlice.indexOf('await onOpen(seed);'));
  expect(afterOpenSlice.indexOf('await onOpen(seed);')).toBeLessThan(afterOpenSlice.indexOf('catch'));
  expect(afterOpenSlice.indexOf('getXLN().then(')).toBeLessThan(afterOpenSlice.indexOf('removeVault('));
  expect(afterOpenSlice).toContain('runtime lock rollback failed');
  expect(gateSource.slice(gateSource.indexOf('const importPhrase ='))).toContain(
    "if (backupEnabled || (restore && restoreSource === 'tower')) normalizeTowerUrl(towerUrl);",
  );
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
