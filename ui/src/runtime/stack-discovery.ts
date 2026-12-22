import { TestnetRestart } from './retired-testnet-reset';
import type { Stack } from './hosted';
import { sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { isDemoNetwork } from '../../../frontend/src/lib/config/demo-accounts';

export function firstTestHubs(stack: Stack) {
  if (!isDemoNetwork(stack.jurisdictions.map(chain => chain.chainId))) return [];
  return stack.hubs.filter(hub => sameJurisdictionIdentity(hub, stack.jurisdiction));
}

/** An explicit choice never falls back to a different hub after re-discovery. */
export function chooseFirstTestHub(stack: Stack, selectedId: string): Stack {
  if (!selectedId) return stack;
  const chosen = firstTestHubs(stack).find(hub => hub.online && hub.entityId === selectedId);
  if (!chosen) throw new Error('Selected test hub unavailable. Please choose another hub.');
  return { ...stack, firstHubId: chosen.entityId };
}

/** Gate discovery always reaches a terminal view; a failure grants no usable stack. */
export async function settleStackDiscovery(
  discovery: Promise<Stack | null>,
): Promise<{ stack: Stack | null; error: string | null; restart?: TestnetRestart }> {
  try {
    return { stack: await discovery, error: null };
  } catch (error) {
    if (error instanceof TestnetRestart) return { stack: null, error: error.message, restart: error };
    return { stack: null, error: error instanceof Error ? error.message : String(error) };
  }
}
