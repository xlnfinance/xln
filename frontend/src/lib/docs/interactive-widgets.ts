import { buildAllowanceClampSimulator } from './widgets/allowance-clamp-sim.ts';
import { buildBatchScratchSimulator } from './widgets/batch-scratch-sim.ts';
import { buildDisputeTimelineSimulator } from './widgets/dispute-timeline-sim.ts';
import { buildTrailCueCard, parseKeyValues } from './widgets/dom.ts';
import { buildHankoDagSimulator } from './widgets/hanko-dag-sim.ts';
import { buildHashLadderSimulator, buildTermLoanSimulator } from './widgets/product-sims.ts';
import { buildQuantizerSimulator } from './widgets/quantizer-sim.ts';
import { buildReserveCreditSimulator } from './widgets/reserve-credit-sim.ts';
import { buildSettlementRegionsSimulator } from './widgets/settlement-regions-sim.ts';
import { buildSwapConeSimulator } from './widgets/swap-cone-sim.ts';

const SIM_BUILDERS: Readonly<Record<string, () => HTMLElement>> = {
  'reserve-credit': buildReserveCreditSimulator,
  quantizer: buildQuantizerSimulator,
  'swap-cone': buildSwapConeSimulator,
  'settlement-regions': buildSettlementRegionsSimulator,
  'allowance-clamp': buildAllowanceClampSimulator,
  'dispute-timeline': buildDisputeTimelineSimulator,
  'batch-scratch': buildBatchScratchSimulator,
  'hanko-dag': buildHankoDagSimulator,
  'hashladder-crossj': buildHashLadderSimulator,
  'termloan-accrual': buildTermLoanSimulator,
};

export function enhanceInteractiveWidgets(root: HTMLElement): void {
  for (const code of [...root.querySelectorAll('pre > code.language-xln-trail')]) {
    const pre = code.parentElement;
    if (!pre) continue;
    const cfg = parseKeyValues(code.textContent ?? '');
    pre.replaceWith(buildTrailCueCard(cfg));
  }

  for (const code of [...root.querySelectorAll('pre > code.language-xln-sim')]) {
    const pre = code.parentElement;
    if (!pre) continue;
    const cfg = parseKeyValues(code.textContent ?? '');
    const kind = cfg['kind']?.trim();
    if (!kind) throw new Error('MISSING_XLN_SIM_KIND');
    const builder = SIM_BUILDERS[kind];
    if (!builder) throw new Error(`UNKNOWN_XLN_SIM_KIND:${kind}`);
    pre.replaceWith(builder());
  }
}
