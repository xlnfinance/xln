import { offerRevealPorts } from '@xln/core/node/watchtower/client';
import { revealPortOrdersOf } from '@xln/core/node/watchtower/reveal-port';
import { withRuntimeCommittedRead } from '@xln/core/runtime/frame/lifecycle/writer-lock';
import type { RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { create } from 'zustand';

/** The live cross-network swaps that one of this wallet's towers covers while this device is offline. */
export const useCoveredSwaps = create<{ swapIds: ReadonlySet<string> }>(() => ({ swapIds: new Set() }));

// Discard late replies after a vault or tower change, including in-flight reads.
let round = 0;
export function clearRevealCoverage(): void {
  round++;
  useCoveredSwaps.setState({ swapIds: new Set() });
}

/** Reads the live swaps now and lets the towers answer in their own time, so a slow tower delays no backup. */
export async function syncRevealPorts(env: RuntimeReplica, towers: readonly string[]): Promise<void> {
  const current = ++round;
  const orders = await withRuntimeCommittedRead(env, () => revealPortOrdersOf(env.state.eReplicas.values()));
  if (current !== round) return;
  void offerRevealPorts(orders, towers, window.location.href).then(swapIds => {
    if (current === round) useCoveredSwaps.setState({ swapIds });
  });
}
