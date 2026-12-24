import { describe, expect, test } from 'bun:test';
import { isDisposableLocalTestnet, resolveDeployVersionAction } from '../../../frontend/src/lib/utils/deployVersionPolicy';
import { computeJurisdictionsNetworkVersion } from '../../../core/jurisdiction/adapter/kernel/jurisdictions-version';

const chain = (chainId: number, depository: string, rpc = '/rpc') => ({ status: 'active', chainId, rpc, entityRegistryDeploymentBlock: 7, contracts: { depository } });
const versionOf = (jurisdictions: Record<string, unknown>, extra = {}) => computeJurisdictionsNetworkVersion({ version: '1', jurisdictions, ...extra });

describe('deploy version policy', () => {
  test('automatic reset is restricted to development on loopback hosts', () => {
    for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
      expect(isDisposableLocalTestnet(true, hostname)).toBe(true);
      expect(isDisposableLocalTestnet(false, hostname)).toBe(false);
    }
    expect(isDisposableLocalTestnet(true, 'xln.finance')).toBe(false);
    expect(isDisposableLocalTestnet(true, 'localhost.example.com')).toBe(false);
  });
  test('a test network is cleared by itself, also when a network with real money takes its place', () => {
    expect(resolveDeployVersionAction('old', 'new', true, true)).toBe('reset-ephemeral-testnet');
    expect(resolveDeployVersionAction('old', 'new', false, true)).toBe('reset-ephemeral-testnet');
  });

  test('mainnet or unknown prior deploy remains fail-closed even if new catalog says ephemeral', () => {
    expect(resolveDeployVersionAction('old', 'new', true, false)).toBe('require-recovery');
    expect(resolveDeployVersionAction('old', 'new', true)).toBe('require-recovery');
  });

  test('mainnet mismatch remains fail-closed', () => {
    expect(resolveDeployVersionAction('old', 'new', false, false)).toBe('require-recovery');
  });

  test('only other contracts retire saved state; settings and new chains do not', () => {
    const saved = versionOf({ ethereum: chain(1, '0xaa') });
    const settings = versionOf({ ethereum: chain(1, '0xaa', '/rpc3') }, { defaults: { gasLimit: 2 }, jurisdictionAnnouncements: [{}] });
    const added = versionOf({ tron: chain(728126428, '0xbb'), ethereum: chain(1, '0xaa') });
    const replaced = versionOf({ ethereum: chain(1, '0xcc') });
    expect(settings).toBe(saved);
    // A chain announced before its contracts exist is not yet a network anybody holds money on.
    expect(versionOf({ ethereum: { ...chain(1, '0xaa'), status: 'retired' }, tron: { status: 'pending', chainId: 728126428, contracts: {} } })).toBe(saved);
    expect(resolveDeployVersionAction(saved, added, false, false)).toBe('persist-current');
    expect(resolveDeployVersionAction(saved, replaced, false, false)).toBe('require-recovery');
    // Its contracts stay on chain, so a chain the operator stops offering is no reason to delete state.
    expect(resolveDeployVersionAction(added, saved, false, false)).toBe('persist-current');
    expect(resolveDeployVersionAction(added, versionOf({ tron: chain(728126428, '0xdd') }), false, false)).toBe('require-recovery');
    // A catalog that now calls itself a testnet never inherits the state of a real network.
    expect(resolveDeployVersionAction(saved, added, true, false)).toBe('require-recovery');
  });

  test('a valueless testnet keeps wallet state through a rollout and drops it when its chain starts again', () => {
    const before = versionOf({ test: chain(31337, '0xaa') }, { ephemeralTestnet: true });
    const rollout = versionOf({ test: chain(31337, '0xaa', '/rpc3') }, { ephemeralTestnet: true });
    const restarted = versionOf({ test: chain(31337, '0xcc') }, { ephemeralTestnet: true });
    expect(resolveDeployVersionAction(before, rollout, true, true)).toBe('continue');
    expect(resolveDeployVersionAction(before, restarted, true, true)).toBe('reset-ephemeral-testnet');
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
