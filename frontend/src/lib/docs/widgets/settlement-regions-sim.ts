import { el, fmtUsd, makeRangeControl, setStat, svgEl } from './dom.ts';

interface RegionPreset {
  label: string;
  c: number;
  delta: number;
  grossReserve: number;
  seniorDebt: number;
  note: string;
}

const PRESETS: readonly RegionPreset[] = [
  {
    label: 'Region II · 0 < Δ < C ($8k / $12k)',
    c: 12000, delta: 8000, grossReserve: 1500, seniorDebt: 0,
    note: 'Region II (0 < Δ_final < C): 100% settled from locked 2-of-2 collateral ($8,000 Left, $4,000 Right). Zero reserve sweep or debt.',
  },
  {
    label: 'Region III · Δ ≥ C ($14k + $500 Reserve)',
    c: 12000, delta: 14000, grossReserve: 500, seniorDebt: 0,
    note: 'Region III (Δ_final ≥ C): Left takes all $12,000 C + sweeps $500 spendable Right reserve; remaining $1,500 enters _debts[Right].',
  },
  {
    label: 'Region III · Senior FIFO Ahead ($2k)',
    c: 12000, delta: 15000, grossReserve: 2500, seniorDebt: 2000,
    note: '_enforceDebts pays $2,000 senior creditor first, leaving $500 spendable reserve for Left ($12,500 paid now, $2,500 queued next in FIFO).',
  },
  {
    label: 'Region I · Δ ≤ 0 (−$3k Left Owes Right)',
    c: 12000, delta: -3000, grossReserve: 1000, seniorDebt: 0,
    note: 'Region I (Δ_final ≤ 0): Right takes all $12,000 C + sweeps $1,000 from Left reserve; unpaid $2,000 enters _debts[Left].',
  },
];

export function buildSettlementRegionsSimulator(): HTMLElement {
  let c = 12000;
  let delta = 14000;
  let grossReserve = 500;
  let seniorDebt = 0;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'settlement-regions');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'DEPOSITORY._APPLYACCOUNTDELTA · 3-REGION TRICHOTOMY & FIFO _DEBTS'),
    el('span', 'xln-sim-formula', 'Δ ≤ 0  |  0 < Δ < C  |  Δ ≥ C'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 124', class: 'xln-sim-svg', role: 'img', 'aria-label': 'Three settlement regions and FIFO queue' });

  const reg1 = svgEl('rect', { x: '28', y: '18', width: '160', height: '26', fill: '#1b1b20', stroke: '#3f3f46', 'stroke-width': '1' });
  const reg2 = svgEl('rect', { x: '188', y: '18', width: '304', height: '26', fill: '#1b1b20', stroke: '#3f3f46', 'stroke-width': '1' });
  const reg3 = svgEl('rect', { x: '492', y: '18', width: '160', height: '26', fill: '#1b1b20', stroke: '#3f3f46', 'stroke-width': '1' });
  const t1 = svgEl('text', { x: '108', y: '35', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'I: Δ_final ≤ 0');
  const t2 = svgEl('text', { x: '340', y: '35', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'II: 0 < Δ_final < C');
  const t3 = svgEl('text', { x: '572', y: '35', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'III: Δ_final ≥ C');

  const barBg = svgEl('rect', { x: '28', y: '62', width: '624', height: '24', fill: '#18181c', stroke: '#3f3f46', 'stroke-width': '1' });
  const barCollLeft = svgEl('rect', { x: '28', y: '62', width: '0', height: '24', fill: '#f4f4f5' });
  const barCollRight = svgEl('rect', { x: '28', y: '62', width: '0', height: '24', fill: '#52525b' });
  const barSweep = svgEl('rect', { x: '28', y: '62', width: '0', height: '24', fill: '#a1a1aa' });
  const barDebt = svgEl('rect', { x: '28', y: '62', width: '0', height: '24', fill: '#27272a', stroke: '#ffffff', 'stroke-width': '1', 'stroke-dasharray': '3 2' });
  const queueLbl = svgEl('text', { x: '340', y: '108', fill: '#e4e4e7', 'font-size': '10.6', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  svg.append(reg1, reg2, reg3, t1, t2, t3, barBg, barCollLeft, barCollRight, barSweep, barDebt, queueLbl);
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', PRESETS[1]?.note ?? '');
  const clearPresets = (): void => {
    for (const b of presetBtns) b.classList.remove('active');
    noteEl.textContent = 'Custom parameters: inspect exact collateral split, senior FIFO sweep, and newly queued _debts.';
  };

  const controls = el('div', 'xln-sim-controls');
  const sC = makeRangeControl('Locked Collateral C', 0, 20000, 500, c, fmtUsd, (v) => { c = v; clearPresets(); render(); });
  const sD = makeRangeControl('Final Allocation Δ_final', -6000, 24000, 500, delta, fmtUsd, (v) => { delta = v; clearPresets(); render(); });
  const sR = makeRangeControl('Debtor Gross Reserve', 0, 6000, 250, grossReserve, fmtUsd, (v) => { grossReserve = v; clearPresets(); render(); });
  const sS = makeRangeControl('Prior Senior FIFO Debt', 0, 4000, 250, seniorDebt, fmtUsd, (v) => { seniorDebt = v; clearPresets(); render(); });
  controls.append(sC.wrap, sD.wrap, sR.wrap, sS.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rLeft, rRight, rSweep, rQueue] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rLeft, rRight, rSweep, rQueue);

  function highlightRegion(active: 1 | 2 | 3): void {
    const boxes: Array<[SVGElement, SVGElement, boolean]> = [
      [reg1, t1, active === 1], [reg2, t2, active === 2], [reg3, t3, active === 3],
    ];
    for (const [box, txt, on] of boxes) {
      box.setAttribute('fill', on ? '#ffffff' : '#1b1b20');
      box.setAttribute('stroke', on ? '#ffffff' : '#3f3f46');
      txt.setAttribute('fill', on ? '#000000' : '#a1a1aa');
      txt.setAttribute('font-weight', on ? '700' : '400');
    }
  }

  function render(): void {
    sC.input.value = String(c); sC.valSpan.textContent = fmtUsd(c);
    sD.input.value = String(delta); sD.valSpan.textContent = fmtUsd(delta);
    sR.input.value = String(grossReserve); sR.valSpan.textContent = fmtUsd(grossReserve);
    sS.input.value = String(seniorDebt); sS.valSpan.textContent = fmtUsd(seniorDebt);

    let leftBase = 0;
    let rightBase = 0;
    let shortfall = 0;
    let creditor = 'None';
    if (delta <= 0) {
      highlightRegion(1);
      rightBase = c; shortfall = -delta; creditor = shortfall > 0 ? 'Right' : 'None';
    } else if (delta < c) {
      highlightRegion(2);
      leftBase = delta; rightBase = c - delta;
    } else {
      highlightRegion(3);
      leftBase = c; shortfall = delta - c; creditor = shortfall > 0 ? 'Left' : 'None';
    }

    // Depository._applyAccountDelta invokes _settleShortfall / _enforceDebts strictly when shortfall > 0.
    const seniorPaid = shortfall > 0 ? Math.min(grossReserve, seniorDebt) : 0;
    const spendable = shortfall > 0 ? Math.max(0, grossReserve - seniorDebt) : grossReserve;
    const seniorRem = Math.max(0, seniorDebt - seniorPaid);
    const swept = Math.min(shortfall, spendable);
    const queued = Math.max(0, shortfall - swept);
    const leftTotal = leftBase + (creditor === 'Left' ? swept : 0);
    const rightTotal = rightBase + (creditor === 'Right' ? swept : 0);

    const totalClaim = Math.max(1, c + shortfall);
    const wCollLeft = (leftBase / totalClaim) * 624;
    const wCollRight = (rightBase / totalClaim) * 624;
    const wSweep = (swept / totalClaim) * 624;
    const wDebt = (queued / totalClaim) * 624;
    barCollLeft.setAttribute('width', String(wCollLeft));
    barCollRight.setAttribute('x', String(28 + wCollLeft)); barCollRight.setAttribute('width', String(wCollRight));
    barSweep.setAttribute('x', String(28 + wCollLeft + wCollRight)); barSweep.setAttribute('width', String(wSweep));
    barDebt.setAttribute('x', String(28 + wCollLeft + wCollRight + wSweep)); barDebt.setAttribute('width', String(wDebt));

    if (shortfall === 0) {
      queueLbl.textContent = `100% collateral-settled inside [0, C]: _settleShortfall not invoked (white=Left C, slate=Right C; prior FIFO untouched: ${fmtUsd(seniorDebt)})`;
    } else if (queued > 0) {
      const seniorPrefix = seniorRem > 0 ? `[seq #1 senior rem ${fmtUsd(seniorRem)}] → [seq #2 ` : `[seq #1 `;
      queueLbl.textContent = `FIFO _debts: ${seniorPrefix}${creditor} queued ${fmtUsd(queued)}] (white=Left C, slate=Right C, gray=sweep, dashed=FIFO)`;
    } else {
      queueLbl.textContent = `Shortfall fully covered by reserve sweep (senior paid ${fmtUsd(seniorPaid)}, spendable left ${fmtUsd(spendable - swept)}, new FIFO $0)`;
    }

    setStat(rLeft, 'Left Total Payout (C + Sweep)', fmtUsd(leftTotal));
    setStat(rRight, 'Right Total Payout (C + Sweep)', fmtUsd(rightTotal));
    setStat(rSweep, 'Debtor Reserve Swept', fmtUsd(swept));
    setStat(rQueue, 'New FIFO _debts Entry', fmtUsd(queued));
  }

  PRESETS.forEach((p, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 1 ? ' active' : ''}`, p.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      c = p.c; delta = p.delta; grossReserve = p.grossReserve; seniorDebt = p.seniorDebt;
      noteEl.textContent = p.note;
      for (const b of presetBtns) b.classList.remove('active');
      btn.classList.add('active');
      render();
    });
    presetBtns.push(btn);
    presetBar.appendChild(btn);
  });

  render();
  root.append(head, presetBar, svgWrap, noteEl, controls, readouts);
  return root;
}
