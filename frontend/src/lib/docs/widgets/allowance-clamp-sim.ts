import { el, fmtUsd, makeRangeControl, setStat, svgEl } from './dom.ts';

interface ClampPreset {
  label: string;
  shift1: number;
  allowL1: number;
  tokens: number;
  nCond: number;
  clauses: number;
  note: string;
}

const PRESETS: readonly ClampPreset[] = [
  {
    label: 'Clamped Excess (+$750 vs +$500 A_L)',
    shift1: 750, allowL1: 500, tokens: 4, nCond: 6, clauses: 6,
    note: 'Δ^(0) = $1,000; Group 1 shifts +$750 while A_L = $500 ⇒ Court clamps Δ^(1) at $1,500 (+$250 discarded). Gas = 4.256M ≤ 5.000M.',
  },
  {
    label: 'Within Allowance (+$350 ≤ +$500 A_L)',
    shift1: 350, allowL1: 500, tokens: 3, nCond: 4, clauses: 4,
    note: 'Group 1 shift (+$350) lies inside [−$400, +$500], settling exact Δ^(1) = $1,350. Worst-case gas = 3.888M ≤ 5.000M.',
  },
  {
    label: 'Max 9 Tokens, K=2, N_cond=0 (4.972M)',
    shift1: 400, allowL1: 500, tokens: 9, nCond: 0, clauses: 2,
    note: 'At n = 9 tokens, N_cond = 0, and K = 2 Clause groups: 3.000M + 1.800M + 0 + 0.172M = 4.972M ≤ 5.000M admission cap.',
  },
  {
    label: 'Rejected: n=9, K=2, N_cond=3 (5.002M)',
    shift1: 400, allowL1: 500, tokens: 9, nCond: 3, clauses: 2,
    note: 'Adding N_cond = 3 conditions (+30k gas) pushes 4.972M → 5.002M > 5.000M ⇒ Runtime pre-sign admission rejects before signing.',
  },
];

export function buildAllowanceClampSimulator(): HTMLElement {
  const baseDelta = 1000;
  const allowR1 = 400;
  let shift1 = 750;
  let allowL1 = 500;
  let tokens = 4;
  let nCond = 6;
  let clauses = 6;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'allowance-clamp');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'COURT._APPLYTRANSFORMER & DISPUTE-GAS-BUDGET.TS · ALLOWANCE CLAMP & 5M GATE'),
    el('span', 'xln-sim-formula', '3M + 200k·n + 10k·N_cond + (50k + 4k·n)·K ≤ 5M'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 128', class: 'xln-sim-svg', role: 'img', 'aria-label': 'Allowance clamp and 5M dispute gas meter' });

  const bandRect = svgEl('rect', { y: '20', height: '24', fill: '#27272a', stroke: '#a1a1aa', 'stroke-width': '1.2' });
  const baseTick = svgEl('line', { y1: '14', y2: '50', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '2 2' });
  const rawLine = svgEl('line', { y1: '32', y2: '32', stroke: '#71717a', 'stroke-width': '2', 'stroke-dasharray': '4 3' });
  const clampLine = svgEl('line', { y1: '32', y2: '32', stroke: '#ffffff', 'stroke-width': '3.5' });
  const clampDot = svgEl('circle', { cy: '32', r: '4.5', fill: '#ffffff' });
  const clampLbl = svgEl('text', { x: '340', y: '62', fill: '#e4e4e7', 'font-size': '10.6', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  const gasTrack = svgEl('rect', { x: '28', y: '78', width: '624', height: '20', fill: '#18181c', stroke: '#3f3f46', 'stroke-width': '1' });
  const gasBase = svgEl('rect', { x: '28', y: '78', height: '20', fill: '#52525b' });
  const gasTok = svgEl('rect', { y: '78', height: '20', fill: '#a1a1aa' });
  const gasCls = svgEl('rect', { y: '78', height: '20', fill: '#f4f4f5' });
  const capLine = svgEl('line', { y1: '72', y2: '104', stroke: '#ffffff', 'stroke-width': '2' });
  const gasLbl = svgEl('text', { x: '340', y: '116', fill: '#d4d4d8', 'font-size': '10.4', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  svg.append(bandRect, baseTick, rawLine, clampLine, clampDot, clampLbl, gasTrack, gasBase, gasTok, gasCls, capLine, gasLbl);
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', PRESETS[0]?.note ?? '');
  const clearPresets = (): void => {
    for (const b of presetBtns) b.classList.remove('active');
    noteEl.textContent = 'Custom state: adjust raw shift δ₁, token count n, condition count N_cond, and Clause groups K.';
  };

  const controls = el('div', 'xln-sim-controls');
  const sShift = makeRangeControl('Group 1 Raw Shift δ₁', -800, 1000, 50, shift1, fmtUsd, (v) => { shift1 = v; clearPresets(); render(); });
  const sTok = makeRangeControl('Token Count n', 1, 12, 1, tokens, (v) => `${v} tokens`, (v) => { tokens = v; clearPresets(); render(); });
  const sCond = makeRangeControl('Conditions N_cond', 0, 32, 1, nCond, (v) => `${v} cond`, (v) => { nCond = v; clearPresets(); render(); });
  const sCls = makeRangeControl('Clause Groups K', 0, 20, 1, clauses, (v) => `${v} groups`, (v) => { clauses = v; clearPresets(); render(); });
  controls.append(sShift.wrap, sTok.wrap, sCond.wrap, sCls.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rRaw, rClamped, rGas, rAdmit] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rRaw, rClamped, rGas, rAdmit);

  const toX = (val: number): number => 28 + ((Math.max(0, Math.min(2200, val))) / 2200) * 624;

  function render(): void {
    if (nCond > 0 && clauses === 0) clauses = 1;
    sShift.input.value = String(shift1); sShift.valSpan.textContent = fmtUsd(shift1);
    sTok.input.value = String(tokens); sTok.valSpan.textContent = `${tokens} tokens`;
    sCond.input.value = String(nCond); sCond.valSpan.textContent = `${nCond} cond`;
    sCls.input.min = nCond > 0 ? '1' : '0';
    sCls.input.value = String(clauses); sCls.valSpan.textContent = `${clauses} groups`;

    const [lo, hi] = [baseDelta - allowR1, baseDelta + allowL1];
    const rawEnd = baseDelta + shift1;
    const clampedEnd = Math.max(lo, Math.min(hi, rawEnd));

    const [xLo, xHi, xBase, xRaw, xClamped] = [toX(lo), toX(hi), toX(baseDelta), toX(rawEnd), toX(clampedEnd)];
    bandRect.setAttribute('x', String(xLo)); bandRect.setAttribute('width', String(Math.max(2, xHi - xLo)));
    baseTick.setAttribute('x1', String(xBase)); baseTick.setAttribute('x2', String(xBase));
    rawLine.setAttribute('x1', String(xBase)); rawLine.setAttribute('x2', String(xRaw));
    clampLine.setAttribute('x1', String(xBase)); clampLine.setAttribute('x2', String(xClamped));
    clampDot.setAttribute('cx', String(xClamped));
    clampLbl.textContent = `Allowed Band [${fmtUsd(lo)}, ${fmtUsd(hi)}] around Δ^(0)=${fmtUsd(baseDelta)} · Raw=${fmtUsd(rawEnd)} → Clamped=${fmtUsd(clampedEnd)}`;

    // Exact core/account/validation/dispute-gas-budget.ts:15 formula
    const gBase = 3_000_000;
    const gTok = 200_000 * tokens;
    const gCondCls = 10_000 * nCond + (50_000 + 4_000 * tokens) * clauses;
    const totalGas = gBase + gTok + gCondCls;
    const scaleMax = 6_250_000;
    const wBase = (gBase / scaleMax) * 624;
    const wTok = (gTok / scaleMax) * 624;
    const wCls = Math.min(624 - wBase - wTok, (gCondCls / scaleMax) * 624);
    const xCap = 28 + (5_000_000 / scaleMax) * 624;

    gasBase.setAttribute('width', String(wBase));
    gasTok.setAttribute('x', String(28 + wBase)); gasTok.setAttribute('width', String(wTok));
    gasCls.setAttribute('x', String(28 + wBase + wTok)); gasCls.setAttribute('width', String(Math.max(0, wCls)));
    capLine.setAttribute('x1', String(xCap)); capLine.setAttribute('x2', String(xCap));

    const admitted = totalGas <= 5_000_000;
    gasLbl.textContent = `3.000M base + ${(gTok / 1e6).toFixed(3)}M tok + ${((10_000 * nCond) / 1e6).toFixed(3)}M cond + ${(((50_000 + 4_000 * tokens) * clauses) / 1e6).toFixed(3)}M groups = ${(totalGas / 1e6).toFixed(3)}M`;

    setStat(rRaw, 'Raw Target (Δ⁰ + δ₁)', fmtUsd(rawEnd));
    setStat(rClamped, 'Clamped Δ^(1)', fmtUsd(clampedEnd));
    setStat(rGas, 'Dispute Gas Charge', `${(totalGas / 1e6).toFixed(3)}M`);
    setStat(rAdmit, 'Runtime Pre-Sign Gate', admitted ? 'ADMITTED (≤ 5M)' : 'REJECTED (> 5M)');
  }

  PRESETS.forEach((p, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 0 ? ' active' : ''}`, p.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      shift1 = p.shift1; allowL1 = p.allowL1; tokens = p.tokens; nCond = p.nCond; clauses = p.clauses;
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
