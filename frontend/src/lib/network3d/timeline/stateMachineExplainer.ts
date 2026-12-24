/**
 * What the Details of a step say about the state machine, derived from its timeline:
 * 1. Beat markers along the scrubber: the steps where an authored cue begins, by tone.
 * 2. What kind of transition the step was, between whom, and whether it touched the chain.
 */

import { activeNetworkMachineCue, type NetworkMachineStep } from '../networkMachine';
import type { NetworkMotionKind, NetworkStepMotion } from './networkStepMotion';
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
}>;

/** By the title alone: it says what the step is, while the text below it may only mention a dispute or a debt. */
function categoryOf(title: string): BeatCategory {
  const words = title.toLowerCase();
  if (/debt|queue|first-come|insolven/.test(words)) return 'debt';
  if (/dispute|exits|challenge|window|freez|frozen|stops responding|silent|expired|timeout/.test(words)) return 'dispute';
  if (/collateral|rebalanc|settle|capital|recovers|made whole|refund/.test(words)) return 'collateral';
  if (/pay|paid|credit|swap|order|fill|lock|secret|hash|forward/.test(words)) return 'payment';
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
      category: categoryOf(cue.title),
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

/** What an entry that one bank signs and sends to the other is about. */
const ENTRY_LABELS: ReadonlyArray<[NetworkMotionKind, string]> = [
  ['swap', 'Swap order signed'],
  ['htlc_lock', 'Payment put on hold'],
  ['htlc_resolve', 'Secret shown, which releases the money on hold'],
  ['settlement', 'On-chain settlement being agreed'],
  ['j_claim', 'On-chain result entered in the account'],
  ['payment', 'Payment signed'],
  ['credit', 'Credit limit changed'],
];

/** What the step was, and who sent the entry to whom. An arrow follows the entry, not the money. */
function describeTransition(
  motion: NetworkStepMotion | null,
  moved: ReturnType<typeof ledgerMoved>,
  cueTitle: string,
  nameOf: (entityId: string) => string,
): Pick<StateMachineStepBadge, 'transitionLabel' | 'actorsLabel'> {
  const flows = motion?.flows ?? [];
  const sent = (transitionLabel: string, kind: NetworkMotionKind) => ({
    transitionLabel,
    actorsLabel: flows.filter((flow) => flow.kind === kind).map((flow) => `${nameOf(flow.fromEntityId)} → ${nameOf(flow.toEntityId)}`).join(', '),
  });
  if (moved.debts) return { transitionLabel: 'Debts in the Depository changed', actorsLabel: '' };
  if (moved.collateral && moved.reserves) return { transitionLabel: 'Money moved between a reserve and an account', actorsLabel: '' };
  if (moved.reserves) return { transitionLabel: 'Reserves moved in the Depository', actorsLabel: '' };
  if (/dispute|challenge|exits/i.test(cueTitle)) return { transitionLabel: 'Dispute under way', actorsLabel: '' };
  const entry = ENTRY_LABELS.find(([kind]) => flows.some((flow) => flow.kind === kind));
  if (entry) return sent(entry[1], entry[0]);
  if ((motion?.jFinalized ?? 0) > 0) return { transitionLabel: 'Block final', actorsLabel: '' };
  if (motion && motion.jSubmissions.length > 0) return { transitionLabel: 'Transaction sent to the Depository', actorsLabel: motion.jSubmissions.map(nameOf).join(', ') };
  if (flows.some((flow) => flow.kind === 'ack')) return sent('Entry confirmed by the other bank', 'ack');
  return { transitionLabel: 'Nothing moved', actorsLabel: '' };
}

export function deriveStepStateMachineBadge(options: {
  step: NetworkMachineStep | null;
  motion: NetworkStepMotion | null;
  ledger: DepositoryLedger | null;
  sourceCount: number;
  labelFor: (entityId: string) => string;
}): StateMachineStepBadge | null {
  const { step, motion, ledger, sourceCount, labelFor } = options;
  if (!step) return null;
  const moved = ledgerMoved(ledger);
  const cueTitle = activeNetworkMachineCue(step.cues)?.title ?? '';
  const cueL1 = /dispute filed|challenge window opens|finalization submitted|settles on-chain|credited on the depository|join the depository/i.test(cueTitle);
  const onchain = moved.reserves || moved.collateral || moved.debts || (motion?.jFinalized ?? 0) > 0 || (motion?.jSubmissions.length ?? 0) > 0 || cueL1;
  const runtimeTag = sourceCount > 1 ? `${sourceCount} runtimes, frame R#${step.event.height}` : `Frame R#${step.event.height}`;
  const chainLabel = onchain
    ? /dispute|challenge|finalization/i.test(cueTitle)
      ? 'On-chain: dispute in the Depository'
      : (motion?.jFinalized ?? 0) > 0 || moved.reserves || moved.collateral || moved.debts
        ? 'On-chain: final in the Depository'
        : 'On-chain: sent to the Depository'
    : 'Off-chain: between the two banks, no gas';
  return {
    runtimeTag,
    chainMode: onchain ? 'onchain' : 'offchain',
    chainLabel,
    ...describeTransition(motion, moved, cueTitle, (entityId) => labelFor(entityId) || entityId.slice(0, 6)),
  };
}
