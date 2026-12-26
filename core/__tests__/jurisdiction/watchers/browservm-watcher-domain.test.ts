import { expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { createJAdapter, DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter';
import { validateBrowserVmState } from '../../../runtime/decode/browser';

test('BrowserVM stack does not reuse the fresh-Anvil watcher domain', async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_337 });
  try {
    const deployer = new ethers.Wallet(DEFAULT_PRIVATE_KEY).address;
    // Court, HankoVerifier, EntityRegistryOps, EntityRegistry, ClauseEvaluator, DepositoryOps and HashLadderRegistry precede Depository.
    const depositoryIndex = 7;
    const freshAnvilDepository = ethers.getCreateAddress({ from: deployer, nonce: depositoryIndex });
    const freshBrowserDepository = ethers.getCreateAddress({ from: deployer, nonce: 1_024 + depositoryIndex });
    expect(adapter.chainId).toBe(31_337);
    expect(adapter.addresses.depository.toLowerCase()).toBe(freshBrowserDepository.toLowerCase());
    expect(adapter.addresses.depository.toLowerCase()).not.toBe(freshAnvilDepository.toLowerCase());
  } finally {
    await adapter.close();
  }
}, 30_000);

test('BrowserVM reset preserves its configured chain and recreates the same fresh chain', async () => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
  try {
    const browserVM = adapter.getBrowserVM();
    if (!browserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');
    const initial = await browserVM.serializeState();

    browserVM.setBlockTimestamp(123_456);
    await browserVM.reset();
    const reset = await browserVM.serializeState();

    expect(browserVM.getChainId()).toBe(31_338n);
    expect(browserVM.getBlockTimestamp()).toBe(0);
    expect(reset.chain).toEqual(initial.chain);
    expect(reset.stateRoot).toBe(initial.stateRoot);
  } finally {
    await adapter.close();
  }
}, 30_000);

test('BrowserVM serialized chain domain is exact and mismatch rejects before state mutation', async () => {
  const source = await createJAdapter({ mode: 'browservm', chainId: 31_337 });
  const target = await createJAdapter({ mode: 'browservm', chainId: 31_338 });
  try {
    const sourceBrowserVM = source.getBrowserVM();
    const targetBrowserVM = target.getBrowserVM();
    if (!sourceBrowserVM || !targetBrowserVM) throw new Error('BROWSERVM_PROVIDER_MISSING');

    const sourceState = await sourceBrowserVM.serializeState();
    const targetBefore = await targetBrowserVM.serializeState();
    expect(sourceState.chainId).toBe(31_337);
    expect(() => validateBrowserVmState(sourceState, 'BROWSERVM_TEST_STATE')).not.toThrow();

    const { chainId: _chainId, ...missingChainId } = sourceState;
    expect(() => validateBrowserVmState(missingChainId, 'BROWSERVM_TEST_STATE'))
      .toThrow('BROWSERVM_TEST_STATE_FIELDS:missing=chainId');
    await expect(targetBrowserVM.restoreState(sourceState))
      .rejects.toThrow('BROWSERVM_STATE_CHAIN_ID_MISMATCH:31337:31338');

    const targetAfter = await targetBrowserVM.serializeState();
    expect(targetAfter).toEqual(targetBefore);
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}, 30_000);
