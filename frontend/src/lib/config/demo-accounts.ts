import { Mnemonic } from 'ethers';
import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';

/** Labels only: every test wallet gets fresh cryptographic entropy at creation. */
export const DEMO_ACCOUNTS = ['A', 'B', 'C', 'D', 'E'].map(label => ({ label }));

export const isDemoNetwork = (chainIds: readonly unknown[]): boolean =>
  chainIds.length > 0 && chainIds.every(id => typeof id === 'number' && VALUELESS_CHAIN_IDS.has(id));

/** Device-unlocked test identities must never bootstrap a real-money jurisdiction. */
export function assertDemoNetwork(chainIds: readonly unknown[]): void {
  if (!isDemoNetwork(chainIds)) {
    throw new Error('Test wallets require the local sandbox or a public testnet.');
  }
}

/** 12 or 24 random words (default 24). They are the whole wallet, so nothing but its owner and the encrypted vault may keep them. */
export function newRecoveryPhrase(words: 12 | 24 = 24): string {
  const entropy = crypto.getRandomValues(new Uint8Array(words === 12 ? 16 : 32));
  try {
    return Mnemonic.fromEntropy(entropy).phrase;
  } finally {
    entropy.fill(0);
  }
}

// Owner policy until mainnet: default to a fresh device wallet on test networks.
// No passphrase or BrainVault work is required. Never change how an existing wallet opens.
export function newTestWalletPhrase(chainIds: readonly unknown[]): string {
  assertDemoNetwork(chainIds);
  return newRecoveryPhrase();
}
