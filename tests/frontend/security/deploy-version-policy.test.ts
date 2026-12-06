import { describe, expect, test } from 'bun:test';
import { isDisposableLocalTestnet, resolveDeployVersionAction } from '../../../frontend/src/lib/utils/deployVersionPolicy';

describe('deploy version policy', () => {
  test('automatic reset is restricted to development on loopback hosts', () => {
    for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
      expect(isDisposableLocalTestnet(true, hostname)).toBe(true);
      expect(isDisposableLocalTestnet(false, hostname)).toBe(false);
    }
    expect(isDisposableLocalTestnet(true, 'xln.finance')).toBe(false);
    expect(isDisposableLocalTestnet(true, 'localhost.example.com')).toBe(false);
  });
  test('fresh testnet deploy resets incompatible local state only when prior state was also ephemeral', () => {
    expect(resolveDeployVersionAction('old', 'new', true, true)).toBe('reset-ephemeral-testnet');
  });

  test('mainnet or unknown prior deploy remains fail-closed even if new catalog says ephemeral', () => {
    expect(resolveDeployVersionAction('old', 'new', true, false)).toBe('require-recovery');
    expect(resolveDeployVersionAction('old', 'new', true)).toBe('require-recovery');
  });

  test('mainnet mismatch remains fail-closed', () => {
    expect(resolveDeployVersionAction('old', 'new', false, false)).toBe('require-recovery');
    expect(resolveDeployVersionAction('old', 'new', false, true)).toBe('require-recovery');
  });

  test('matching or missing versions do not reset data', () => {
    expect(resolveDeployVersionAction('same', 'same', true, false)).toBe('continue');
    expect(resolveDeployVersionAction('', 'new', true, false)).toBe('persist-current');
  });

  test('Svelte layout persistDeployVersion never promotes an existing non-ephemeral store to ephemeral', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync('frontend/src/routes/app/+layout.svelte', 'utf8');
    expect(source).toContain('const safeEphemeral = ephemeralTestnet && (!storedVersion || storedEphemeral);');
  });
});
