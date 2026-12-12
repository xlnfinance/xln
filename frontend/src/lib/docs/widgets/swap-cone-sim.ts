import { el, makeRangeControl, setStat, svgEl } from './dom.ts';

export function buildSwapConeSimulator(): HTMLElement {
  const gMax = 100;
  const wMax = 100;
  let give = 50;
  let want = 55;
  let horizonHours = 2;
  let isStarter = false;
  let fok = false;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'swap-cone');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'CLAUSEEVALUATOR.SOL · 2D SWAPFILL CONE & TAKER FREE-LOOK OPTION'),
    el('span', 'xln-sim-formula', '0 < g ≤ Gmax · 0 < w ≤ Wmax · w·Gmax ≥ g·Wmax'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presets = [
    { label: '50 A → 55 B (2h Hub–Hub · 36 bps)', g: 50, w: 55, h: 2, s: false, f: false },
    { label: '100 A → 100 B (Full Limit)', g: 100, w: 100, h: 2, s: false, f: false },
    { label: '80 A → 70 B (Price Violation → 0)', g: 80, w: 70, h: 2, s: false, f: false },
    { label: 'Starter @ S (0 bps Option)', g: 50, w: 55, h: 2, s: true, f: false },
    { label: '25h Hub–User (128 bps Option)', g: 50, w: 55, h: 25, s: false, f: false },
    { label: 'FoK @ 50 / 55 → Clamped (0, 0)', g: 50, w: 55, h: 2, s: false, f: true },
  ];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 184', class: 'xln-sim-svg', role: 'img', 'aria-label': '2D SwapFill price-improvement cone' });
  const box = svgEl('rect', { x: '56', y: '18', width: '232', height: '136', fill: '#18181b', stroke: '#3f3f46', 'stroke-width': '1' });
  const cone = svgEl('polygon', { points: '56,154 288,18 56,18', fill: '#27272a', stroke: '#a1a1aa', 'stroke-width': '1' });
  const ray = svgEl('line', { x1: '56', y1: '154', x2: '288', y2: '18', stroke: '#e4e4e7', 'stroke-width': '1.5', 'stroke-dasharray': '4 3' });
  const dot = svgEl('circle', { cx: '172', cy: '79', r: '5.5', fill: '#fafafa', stroke: '#09090b', 'stroke-width': '1.5' });
  const xLbl = svgEl('text', { x: '172', y: '172', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'Maker Give g (0..100 Base)');
  const yLbl = svgEl('text', { x: '48', y: '26', fill: '#a1a1aa', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'end' }, 'w=100');
  const y0Lbl = svgEl('text', { x: '48', y: '156', fill: '#71717a', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'end' }, '0');
  const rayLbl = svgEl('text', { x: '280', y: '146', fill: '#71717a', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'end' }, 'Rejected: w·G < g·W');

  const optPanel = svgEl('rect', { x: '316', y: '18', width: '336', height: '136', fill: '#18181b', stroke: '#3f3f46', 'stroke-width': '1' });
  const optTitle = svgEl('text', { x: '330', y: '38', fill: '#a1a1aa', 'font-size': '10', 'font-family': 'ui-monospace, monospace' }, 'FREE-LOOK OPTION (σ = 60% ANNUALIZED)');
  const optBarBg = svgEl('rect', { x: '330', y: '54', width: '308', height: '18', fill: '#27272a' });
  const optBarFill = svgEl('rect', { x: '330', y: '54', width: '48', height: '18', fill: '#f4f4f5' });
  const optLine1 = svgEl('text', { x: '330', y: '96', fill: '#f4f4f5', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace' });
  const optLine2 = svgEl('text', { x: '330', y: '116', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace' });
  const optLine3 = svgEl('text', { x: '330', y: '136', fill: '#d4d4d8', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace' });

  svg.append(box, cone, ray, dot, xLbl, yLbl, y0Lbl, rayLbl, optPanel, optTitle, optBarBg, optBarFill, optLine1, optLine2, optLine3);
  svgWrap.appendChild(svg);

  const controls = el('div', 'xln-sim-controls');
  const cGive = makeRangeControl('Fill Give g', 0, 100, 1, give, (v) => `${v} / 100`, (v) => { give = v; fok = false; render(); });
  const cWant = makeRangeControl('Fill Want w', 0, 100, 1, want, (v) => `${v} / 100`, (v) => { want = v; fok = false; render(); });
  const cHor = makeRangeControl('Challenge Horizon Δt', 2, 25, 1, horizonHours, (v) => `${v} h`, (v) => { horizonHours = v; isStarter = false; render(); });
  controls.append(cGive.wrap, cWant.wrap, cHor.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [sVerdict, sPrice, sRho, sOpt] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(sVerdict, sPrice, sRho, sOpt);

  function render(): void {
    cGive.input.value = String(give);
    cGive.valSpan.textContent = `${give} / 100`;
    cWant.input.value = String(want);
    cWant.valSpan.textContent = `${want} / 100`;
    cHor.input.value = String(horizonHours);
    cHor.valSpan.textContent = isStarter ? '0 h (Starter frozen at S)' : `${horizonHours} h`;

    const positive = give > 0 && want > 0 && give <= gMax && want <= wMax;
    const priceOk = want * gMax >= give * wMax;
    const fokOk = !fok || give === gMax;
    const accepted = positive && priceOk && fokOk;

    const px = 56 + (give / gMax) * 232;
    const py = 154 - (want / wMax) * 136;
    dot.setAttribute('cx', px.toFixed(1));
    dot.setAttribute('cy', py.toFixed(1));
    dot.setAttribute('fill', accepted ? '#fafafa' : '#71717a');

    // Exact clauses-and-books.md §4.2 formula: 0.4 * σ * sqrt(Δt) at σ = 60% annualized (365 * 24 = 8760 h/yr)
    const bps = isStarter ? 0 : Math.round(0.4 * 0.60 * Math.sqrt(horizonHours / (365 * 24)) * 10_000);
    optBarFill.setAttribute('width', String(Math.min(308, (bps / 150) * 308)));
    optLine1.textContent = isStarter
      ? 'Starter commits SwapFill at S (0 bps option)'
      : `Non-starter [S, t_fin] (${horizonHours}h): ≈ ${bps} bps ATM`;
    optLine2.textContent = accepted
      ? `Cone check: ${want}·100 = ${want * 100} ≥ ${give}·100 = ${give * 100}`
      : !priceOk ? `Below limit: ${want}·100 < ${give}·100 ⇒ Clamped (0, 0)` : 'FoK / zero guard ⇒ Soft-clamped to (0, 0)';
    optLine3.textContent = give > 0 && want !== give
      ? `2D witness: g/Gmax = ${(give / 100).toFixed(2)} ≠ w/Wmax = ${(want / 100).toFixed(2)}`
      : 'Scalar ray: g/Gmax = w/Wmax';

    setStat(sVerdict, 'applySwap Delta', accepted ? `−${give} A / +${want} B` : '0 A / 0 B (Clamped)');
    setStat(sPrice, 'Realized Rate (w / g)', give > 0 ? `${(want / give).toFixed(3)} B/A` : '—');
    setStat(sRho, 'Single-ρ Reducible?', give > 0 && want === give ? 'Yes (on limit ray)' : 'No (2D SwapFill)');
    setStat(sOpt, 'Modeled Option Drag', `~${bps} bps`);
  }

  for (const p of presets) {
    const b = el('button', 'xln-sim-preset', p.label);
    b.type = 'button';
    b.addEventListener('click', () => {
      give = p.g; want = p.w; horizonHours = p.h; isStarter = p.s; fok = p.f; render();
    });
    presetBar.appendChild(b);
  }

  render();
  root.append(head, presetBar, svgWrap, controls, readouts);
  return root;
}
