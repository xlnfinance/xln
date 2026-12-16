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
