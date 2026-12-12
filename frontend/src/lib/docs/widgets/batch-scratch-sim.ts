import { el, fmtUsd, makeRangeControl, setStat, svgEl } from './dom.ts';

interface ScratchPreset {
  label: string;
  initRes: number;
  r2rOut: number;
  c2rIn: number;
  r2cOut: number;
  hasDebt: boolean;
  note: string;
}

const PRESETS: readonly ScratchPreset[] = [
  {
    label: '$20k Net Clears $500k Gross (Committed)',
    initRes: 20000, r2rOut: 200000, c2rIn: 480000, r2cOut: 300000, hasDebt: false,
    note: 'R2R (−$200k) temporarily dips scratch deficit to −$180k; C2R (+$480k) repays it to +$300k; R2C (−$300k) closes batch at $0 deficit.',
  },
  {
    label: 'Revert: Final Deficit −$30k ≠ 0',
    initRes: 20000, r2rOut: 230000, c2rIn: 480000, r2cOut: 300000, hasDebt: false,
    note: 'Total outflows ($530k) exceed initial reserve + C2R ($500k), leaving −$30k scratch.deficit at batch end ⇒ atomic revert.',
  },
  {
    label: 'Revert: Unpaid FIFO Debt Blocks Overdraw',
    initRes: 20000, r2rOut: 100000, c2rIn: 480000, r2cOut: 300000, hasDebt: true,
    note: 'When debtOutstanding[initiator][token] > 0, BatchScratch forbids mid-batch overdraw so debtors cannot bypass FIFO enforceDebts.',
  },
];

export function buildBatchScratchSimulator(): HTMLElement {
  let initRes = 20000;
  let r2rOut = 200000;
  let c2rIn = 480000;
  let r2cOut = 300000;
  let hasDebt = false;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'batch-scratch');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'DEPOSITORY.PROCESSBATCH · BATCHSCRATCH INTRA-BATCH FLASH NETTING'),
    el('span', 'xln-sim-formula', 'R2R (−) → C2R / Settle (+) → R2C (−) → deficit == 0'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];
  const debtBtn = el('button', 'xln-sim-preset', 'Prior FIFO Debt: 0 (Overdraw Allowed)');
  debtBtn.type = 'button';

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 124', class: 'xln-sim-svg', role: 'img', 'aria-label': 'BatchScratch intra-batch balance steps' });
  const zeroLine = svgEl('line', { x1: '28', y1: '64', x2: '652', y2: '64', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '3 3' });
  svg.appendChild(zeroLine);

  const stepLabels = ['0. Start', '1. After R2R', '2. After C2R', '3. End (R2C)'];
  const bars: SVGRectElement[] = [];
  const valTexts: SVGTextElement[] = [];
  stepLabels.forEach((lbl, i) => {
    const x = 64 + i * 150;
    const bar = svgEl('rect', { x: String(x), y: '64', width: '88', height: '2', fill: '#f4f4f5' });
    const vTxt = svgEl('text', { x: String(x + 44), y: '18', fill: '#ffffff', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
    const sTxt = svgEl('text', { x: String(x + 44), y: '115', fill: '#a1a1aa', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, lbl);
    bars.push(bar); valTexts.push(vTxt);
    svg.append(bar, vTxt, sTxt);
  });
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', PRESETS[0]?.note ?? '');
  let customMode = false;
  const markCustom = (): void => {
    customMode = true;
    for (const b of presetBtns) b.classList.remove('active');
  };

  const controls = el('div', 'xln-sim-controls');
  const sInit = makeRangeControl('Initial J-Reserve', 0, 100000, 5000, initRes, fmtUsd, (v) => { initRes = v; markCustom(); render(); });
  const sR2R = makeRangeControl('Step 1: Outgoing R2R (−)', 0, 300000, 10000, r2rOut, fmtUsd, (v) => { r2rOut = v; markCustom(); render(); });
  const sC2R = makeRangeControl('Step 2: Incoming C2R (+)', 0, 500000, 10000, c2rIn, fmtUsd, (v) => { c2rIn = v; markCustom(); render(); });
  const sR2C = makeRangeControl('Step 3: Outgoing R2C (−)', 0, 350000, 10000, r2cOut, fmtUsd, (v) => { r2cOut = v; markCustom(); render(); });
  controls.append(sInit.wrap, sR2R.wrap, sC2R.wrap, sR2C.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rGross, rPeakDef, rEnd, rStatus] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rGross, rPeakDef, rEnd, rStatus);

  function render(): void {
    sInit.input.value = String(initRes); sInit.valSpan.textContent = fmtUsd(initRes);
    sR2R.input.value = String(r2rOut); sR2R.valSpan.textContent = fmtUsd(r2rOut);
    sC2R.input.value = String(c2rIn); sC2R.valSpan.textContent = fmtUsd(c2rIn);
    sR2C.input.value = String(r2cOut); sR2C.valSpan.textContent = fmtUsd(r2cOut);
    const priorDebt = hasDebt ? 15000 : 0;
    const hasOutflow = r2rOut > 0 || r2cOut > 0;
    const seniorPaid = hasOutflow ? Math.min(initRes, priorDebt) : 0;
    debtBtn.textContent = hasDebt ? 'Initial FIFO Debt: $15k (Swept First, Overdraw Locked)' : 'Initial FIFO Debt: $0 (Overdraw Allowed)';
    debtBtn.classList.toggle('active', hasDebt);

    // Outbound reserve operations sweep up to available reserve (`Math.min(initRes, priorDebt)`) without creating scratch deficit.
    const b0 = initRes - seniorPaid;
    const b1 = b0 - r2rOut;
    const b2 = b1 + c2rIn;
    const b3 = b2 - r2cOut;
    const vals = [b0, b1, b2, b3];
    const maxAbs = Math.max(100000, ...vals.map((v) => Math.abs(v)));

    vals.forEach((v, i) => {
      const bar = bars[i];
      const txt = valTexts[i];
      if (!bar || !txt) return;
      const h = Math.max(2, (Math.abs(v) / maxAbs) * 38);
      if (v >= 0) {
        bar.setAttribute('y', String(64 - h)); bar.setAttribute('height', String(h));
        bar.setAttribute('fill', '#f4f4f5'); bar.removeAttribute('stroke-dasharray');
      } else {
        bar.setAttribute('y', '64'); bar.setAttribute('height', String(h));
        bar.setAttribute('fill', '#27272a'); bar.setAttribute('stroke', '#ffffff');
        bar.setAttribute('stroke-width', '1'); bar.setAttribute('stroke-dasharray', '3 2');
      }
      txt.textContent = fmtUsd(v);
    });

    const peakDef = Math.max(0, -Math.min(...vals));
    const unpaidPrior = hasOutflow && priorDebt > seniorPaid;
    const debtBlocked = hasDebt && (peakDef > 0 || unpaidPrior);
    const committed = !debtBlocked && b3 >= 0;
    if (customMode) {
      noteEl.textContent = committed
        ? `Custom batch COMMITTED: peak scratch deficit ${fmtUsd(peakDef)}, closing spendable reserve ${fmtUsd(b3)}.`
        : debtBlocked
          ? `Custom batch REVERTED: initial FIFO debt ($15k, ${fmtUsd(seniorPaid)} swept) blocks mid-batch overdraw or underfunded spend.`
          : `Custom batch REVERTED: closing balance ${fmtUsd(b3)} leaves unpaid scratch.deficit at batch end.`;
    }

    setStat(rGross, 'Gross Outflows', fmtUsd(r2rOut + r2cOut));
    setStat(rPeakDef, 'Mid-Batch Scratch Deficit', fmtUsd(peakDef));
    setStat(rEnd, 'Closing Spendable Reserve', fmtUsd(b3));
    setStat(rStatus, 'Batch Outcome', committed ? 'COMMITTED' : debtBlocked ? 'REVERT (DEBT > 0)' : 'REVERT (DEFICIT)');
  }

  debtBtn.addEventListener('click', () => { hasDebt = !hasDebt; markCustom(); render(); });
  PRESETS.forEach((p, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 0 ? ' active' : ''}`, p.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      customMode = false;
      initRes = p.initRes; r2rOut = p.r2rOut; c2rIn = p.c2rIn; r2cOut = p.r2cOut; hasDebt = p.hasDebt;
      noteEl.textContent = p.note;
      for (const b of presetBtns) b.classList.remove('active');
      btn.classList.add('active');
      render();
    });
    presetBtns.push(btn);
    presetBar.appendChild(btn);
  });
  presetBar.appendChild(debtBtn);

  render();
  root.append(head, presetBar, svgWrap, noteEl, controls, readouts);
  return root;
}
