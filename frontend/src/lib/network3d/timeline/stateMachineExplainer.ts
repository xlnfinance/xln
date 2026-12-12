/**
 * Pure derivations turning a NetworkMachine timeline into a YouTube-style state-machine explainer:
 * 1. Beat markers along the scrubber (chapters where authored cues begin, classified by tone).
 * 2. Exact R → E → A / J state-machine transition summary for the selected step (0-gas off-chain
 *    bilateral transitions vs L1 Depository settlements, disputes and FIFO debt enforcement).
 */

import { activeNetworkMachineCue, type NetworkMachineStep } from '../networkMachine';
import type { NetworkStepMotion } from './networkStepMotion';
import type { DepositoryLedger } from './presentationStage';

export type BeatCategory = 'setup' | 'payment' | 'collateral' | 'dispute' | 'debt';

export type TimelineBeatMarker = Readonly<{
  stepIndex: number;
  pct: number;
  title: string;
  category: BeatCategory;
}>;

export type StateMachineStepBadge = Readonly<{
  runtimeTag: string;
  chainMode: 'offchain' | 'onchain';
  chainLabel: string;
  transitionLabel: string;
  actorsLabel: string;
  syncLabel: string;
  desynchronized: boolean;
}>;

function classifyBeatText(title: string, what: string): BeatCategory {
  const hay = `${title} ${what}`.toLowerCase();
  if (/debt|queue|first-come|insolven/.test(hay)) return 'debt';
  if (/dispute|exits|challenge|window|stops responding|silent|expired|timeout/.test(hay)) return 'dispute';
  if (/collateral|rebalanc|settle|capital|recovers|made whole|refund/.test(hay)) return 'collateral';
  if (/pay|credit|swap|order|fill|lock|secret|hash|forward/.test(hay)) return 'payment';
  return 'setup';
}

/** Extracts chapter beat ticks along the scrubber where a new authored cue takes over. */
export function deriveTimelineBeatMarkers(steps: readonly NetworkMachineStep[]): TimelineBeatMarker[] {
  if (steps.length === 0) return [];
  const denom = Math.max(1, steps.length - 1);
  const markers: TimelineBeatMarker[] = [];
  let lastCueId = '';
  for (let idx = 0; idx < steps.length; idx += 1) {
    const cue = activeNetworkMachineCue(steps[idx]!.cues);
    if (!cue || cue.id === lastCueId) continue;
    lastCueId = cue.id;
    markers.push({
      stepIndex: idx,
      pct: (idx / denom) * 100,
      title: cue.title,
      category: classifyBeatText(cue.title, cue.what ?? cue.subtitle ?? ''),
    });
  }
  return markers;
}

/** Finds the previous (-1) or next (+1) chapter beat index relative to `currentStep`. */
export function adjacentBeatStep(
  markers: readonly TimelineBeatMarker[],
  currentStep: number,
  direction: -1 | 1,
): number | null {
  if (markers.length === 0) return null;
  if (direction > 0) {
    const next = markers.find((marker) => marker.stepIndex > currentStep);
    return next ? next.stepIndex : null;
  }
  for (let idx = markers.length - 1; idx >= 0; idx -= 1) {
    if (markers[idx]!.stepIndex < currentStep) return markers[idx]!.stepIndex;
  }
  return null;
}

function ledgerMoved(ledger: DepositoryLedger | null): { reserves: boolean; collateral: boolean; debts: boolean } {
  if (!ledger) return { reserves: false, collateral: false, debts: false };
  return {
    reserves: ledger.reserves.some((row) => row.change !== 0n),
    collateral: ledger.collateral.some((row) => row.change !== 0n),
    debts: ledger.debts.some((row) => row.change !== 0n),
  };
}

function inferTransitionLabel(motion: NetworkStepMotion | null, moved: ReturnType<typeof ledgerMoved>, cueTitle: string): string {
  if (moved.debts) return 'FIFO Debt Queue Settlement';
  if (moved.collateral && moved.reserves) return 'Collateral Rebalance';
  if (moved.reserves) return 'Depository Reserve Settlement';
  const kinds = new Set((motion?.flows ?? []).map((flow) => flow.kind));
  if (/dispute|challenge|exits/i.test(cueTitle)) return 'Unilateral Dispute State';
  if (kinds.has('swap')) return 'Signed Orderbook Swap';
  if (kinds.has('htlc_lock')) return 'Hash-Locked Conditional Hold';
  if (kinds.has('htlc_resolve')) return 'Preimage Reveal & Settlement';
  if (kinds.has('settlement') || kinds.has('j_claim')) return 'On-Chain Settlement Claim';
  if (kinds.has('payment')) return 'Bilateral Δ Reallocation';
  if (kinds.has('credit')) return 'Credit Limit Policy Update';
  if ((motion?.jFinalized ?? 0) > 0) return 'Jurisdiction Block Finalized';
  if ((motion?.jSubmissions.length ?? 0) > 0) return 'Depository Tx Submitted';
  if (kinds.has('ack')) return 'Co-Signed Frame ACK';
  return 'Committed State Snapshot';
}

function collectActorNames(motion: NetworkStepMotion | null, labelFor: (id: string) => string): string {
  if (!motion) return '';
  const ids: string[] = [];
  for (const flow of motion.flows) {
    if (!ids.includes(flow.fromEntityId)) ids.push(flow.fromEntityId);
    if (!ids.includes(flow.toEntityId)) ids.push(flow.toEntityId);
  }
  for (const sub of motion.jSubmissions) {
    if (!ids.includes(sub)) ids.push(sub);
  }
  return ids.slice(0, 3).map((id) => labelFor(id) || id.slice(0, 6)).join(' → ');
}

export function deriveStepStateMachineBadge(options: {
  step: NetworkMachineStep | null;
  motion: NetworkStepMotion | null;
  ledger: DepositoryLedger | null;
  sourceCount: number;
  desyncCount: number;
  labelFor: (entityId: string) => string;
}): StateMachineStepBadge | null {
  const { step, motion, ledger, sourceCount, desyncCount, labelFor } = options;
  if (!step) return null;
  const moved = ledgerMoved(ledger);
  const cueTitle = activeNetworkMachineCue(step.cues)?.title ?? '';
  const cueL1 = /dispute filed|challenge window opens|finalization submitted|settles on-chain|credited on the depository|join the depository/i.test(cueTitle);
  const onchain = moved.reserves || moved.collateral || moved.debts || (motion?.jFinalized ?? 0) > 0 || (motion?.jSubmissions.length ?? 0) > 0 || cueL1;
  const runtimeTag = sourceCount > 1 ? `${sourceCount} Runtimes · R#${step.event.height}` : `R#${step.event.height}`;
  const chainLabel = onchain
    ? /dispute|challenge|finalization/i.test(cueTitle)
      ? 'L1 Depository · Dispute'
      : (motion?.jFinalized ?? 0) > 0 || moved.reserves || moved.collateral || moved.debts
        ? 'L1 Depository · Final'
        : 'L1 Depository · Tx'
    : '0 Gas · Off-chain A-Frame';
  return {
    runtimeTag,
    chainMode: onchain ? 'onchain' : 'offchain',
    chainLabel,
    transitionLabel: inferTransitionLabel(motion, moved, cueTitle),
    actorsLabel: collectActorNames(motion, labelFor),
    syncLabel: desyncCount > 0 ? `${desyncCount} Desync` : 'Synced',
    desynchronized: desyncCount > 0,
  };
}
