import { el, fmtUsd, makeRangeControl, setStat, svgEl } from './dom.ts';

interface RcPreset {
  label: string;
  c: number;
  delta: number;
  lLeft: number;
  lRight: number;
  hubReserve: number;
  note: string;
}

const RC_PRESETS: readonly RcPreset[] = [
  {
    label: '01 · Lock $12k C',
    c: 12000, delta: 12000, lLeft: 2000, lRight: 2000, hubReserve: 500,
    note: 'Alice locks $12,000 in 2-of-2 Depository collateral. The entire balance sits inside [0, C].',
  },
  {
    label: '02 · +$2k Salary Inbound',
    c: 12000, delta: 14000, lLeft: 2000, lRight: 2000, hubReserve: 500,
    note: 'Employer routes $2,000 through Hub at 0 gas. Δ moves to $14,000 against rightCreditLimit without pre-locked hub funds.',
  },
  {
    label: '03 · Unilateral R2C (+$2k)',
    c: 14000, delta: 14000, lLeft: 2000, lRight: 2000, hubReserve: 500,
    note: 'Hub submits unilateral ReserveToCollateral (+$2,000) on Depository. C rises to $14,000; all $14,000 is now collateral-backed.',
  },
  {
    label: '04 · Hub Default ($500 Reserve)',
    c: 12000, delta: 14000, lLeft: 2000, lRight: 2000, hubReserve: 500,
    note: 'Before rebalancing, Hub halts with $500 spendable reserve. Court pays $12,000 C + $500 reserve = $12,500 at once; $1,500 enters FIFO _debts.',
  },
  {
    label: '05 · Lower L_R to $0 (Debt Persists)',
    c: 12000, delta: 14000, lLeft: 2000, lRight: 0, hubReserve: 500,
    note: 'Alice lowers L_R from $2,000 to $0 after signing Δ = $14,000. Lowering L_R is prospective: existing $2,000 debt persists and remains enforceable.',
  },
];

export function buildReserveCreditSimulator(): HTMLElement {
  let c = 12000;
  let delta = 14000;
  let lLeft = 2000;
  let lRight = 2000;
  let hubReserve = 500;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'reserve-credit');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'INTERACTIVE STATE MACHINE · DERIVEDELTA & COURT SETTLEMENT'),
    el('span', 'xln-sim-formula', '−L_L ≤ Δ ≤ C + L_R'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 108', class: 'xln-sim-svg', role: 'img', 'aria-label': 'Reserve-Credit Bound SVG' });
  const defs = svgEl('defs', {});
  const hatch = svgEl('pattern', { id: 'xln-credit-hatch', width: '6', height: '6', patternTransform: 'rotate(45 0 0)', patternUnits: 'userSpaceOnUse' });
  hatch.appendChild(svgEl('line', { x1: '0', y1: '0', x2: '0', y2: '6', stroke: '#52525b', 'stroke-width': '1.5' }));
  defs.appendChild(hatch);
  svg.appendChild(defs);

  const leftRect = svgEl('rect', { y: '34', height: '32', fill: 'url(#xln-credit-hatch)', stroke: '#52525b', 'stroke-width': '1' });
  const collRect = svgEl('rect', { y: '30', height: '40', fill: '#f4f4f5', stroke: '#ffffff', 'stroke-width': '1.5' });
  const rightRect = svgEl('rect', { y: '34', height: '32', fill: 'url(#xln-credit-hatch)', stroke: '#52525b', 'stroke-width': '1' });
  const zeroTick = svgEl('line', { y1: '22', y2: '78', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '2 2' });
  const cTick = svgEl('line', { y1: '22', y2: '78', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '2 2' });
  const needleLine = svgEl('line', { y1: '16', y2: '84', stroke: '#ffffff', 'stroke-width': '2.5' });
  const needleDot = svgEl('circle', { cy: '16', r: '4', fill: '#ffffff' });
  const lblLeft = svgEl('text', { y: '98', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace' });
  const lblColl = svgEl('text', { y: '98', fill: '#ffffff', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  const lblRight = svgEl('text', { y: '98', fill: '#a1a1aa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'end' });
  const lblDelta = svgEl('text', { y: '11', fill: '#ffffff', 'font-size': '11', 'font-weight': '600', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  svg.append(leftRect, collRect, rightRect, zeroTick, cTick, needleLine, needleDot, lblLeft, lblColl, lblRight, lblDelta);
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', RC_PRESETS[3]?.note ?? '');
  const clearPresets = (): void => {
    for (const b of presetBtns) b.classList.remove('active');
    noteEl.textContent = 'Custom state: drag sliders to inspect deriveDelta slices and Court dispute payout.';
  };

  const controls = el('div', 'xln-sim-controls');
  const sColl = makeRangeControl('Collateral C', 0, 20000, 500, c, fmtUsd, (v) => { c = v; clearPresets(); render(); });
  const sDelta = makeRangeControl('Net Position Δ', -lLeft, c + lRight, 250, delta, fmtUsd, (v) => { delta = v; clearPresets(); render(); });
  const sCredit = makeRangeControl('Right Credit L_R', 0, 6000, 500, lRight, fmtUsd, (v) => { lRight = v; clearPresets(); render(); });
  const sRes = makeRangeControl('Debtor Spendable Reserve', 0, 4000, 250, hubReserve, fmtUsd, (v) => { hubReserve = v; clearPresets(); render(); });
  controls.append(sColl.wrap, sDelta.wrap, sCredit.wrap, sRes.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rSec, rCred, rPay, rFifo] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rSec, rCred, rPay, rFifo);

  function render(): void {
    const minSlider = Math.min(-lLeft, delta);
    const maxSlider = Math.max(c + lRight, delta);
    sColl.input.value = String(c); sColl.valSpan.textContent = fmtUsd(c);
    sCredit.input.value = String(lRight); sCredit.valSpan.textContent = fmtUsd(lRight);
    sDelta.input.min = String(minSlider); sDelta.input.max = String(maxSlider);
    sDelta.input.value = String(delta); sDelta.valSpan.textContent = fmtUsd(delta);
    sRes.input.value = String(hubReserve); sRes.valSpan.textContent = fmtUsd(hubReserve);

    const isLeftDebtor = delta < 0;
    const leftCollUsd = Math.max(0, Math.min(c, delta));
    const rightCollUsd = Math.max(0, c - leftCollUsd);
    const shortfallUsd = isLeftDebtor ? -delta : Math.max(0, delta - c);
    const reservePaid = Math.min(shortfallUsd, hubReserve);
    const fifoQueued = Math.max(0, shortfallUsd - reservePaid);

    if (!presetBtns.some((b) => b.classList.contains('active'))) {
      if (delta > c + lRight) {
        noteEl.textContent = `Prospective limit exceeded (Δ = ${fmtUsd(delta)} > C + L_R = ${fmtUsd(c + lRight)}): existing signed debt persists; new credit draws blocked.`;
      } else if (isLeftDebtor) {
        noteEl.textContent = `Region I (Δ = ${fmtUsd(delta)} < 0): Right takes all ${fmtUsd(c)} C + sweeps ${fmtUsd(reservePaid)} Left reserve; ${fmtUsd(fifoQueued)} enters _debts[Left].`;
      } else {
        noteEl.textContent = 'Custom state: drag sliders to inspect [0, C] collateral split vs. Court shortfall payout.';
      }
    }

    const [pad, W] = [28, 624];
    const axisMin = Math.min(-lLeft, delta);
    const axisMax = Math.max(c + lRight, delta);
    const span = Math.max(1, axisMax - axisMin);
    const xOf = (val: number): number => pad + ((val - axisMin) / span) * W;
    const [xLeft, x0, xC, xRight, xNeedle] = [xOf(-lLeft), xOf(0), xOf(c), xOf(c + lRight), xOf(delta)];

    leftRect.setAttribute('x', String(xLeft)); leftRect.setAttribute('width', String(Math.max(0, x0 - xLeft)));
    collRect.setAttribute('x', String(x0)); collRect.setAttribute('width', String(Math.max(0, xC - x0)));
    rightRect.setAttribute('x', String(xC)); rightRect.setAttribute('width', String(Math.max(0, xRight - xC)));
    zeroTick.setAttribute('x1', String(x0)); zeroTick.setAttribute('x2', String(x0));
    cTick.setAttribute('x1', String(xC)); cTick.setAttribute('x2', String(xC));
    needleLine.setAttribute('x1', String(xNeedle)); needleLine.setAttribute('x2', String(xNeedle));
    needleDot.setAttribute('cx', String(xNeedle));

    lblLeft.setAttribute('x', String(pad)); lblLeft.textContent = `−L_L (${fmtUsd(-lLeft)})`;
    lblColl.setAttribute('x', String((x0 + xC) / 2)); lblColl.textContent = `[0, C = ${fmtUsd(c)}] Dedicated Collateral`;
    lblRight.setAttribute('x', String(680 - pad)); lblRight.textContent = `C + L_R (${fmtUsd(c + lRight)})`;
    lblDelta.setAttribute('x', String(Math.max(70, Math.min(610, xNeedle)))); lblDelta.textContent = `Δ = ${fmtUsd(delta)}`;

    setStat(rSec, 'Collateral Split (L / R)', `${fmtUsd(leftCollUsd)} / ${fmtUsd(rightCollUsd)}`);
    setStat(rCred, isLeftDebtor ? 'Left → Right Credit Draw' : 'Right → Left Credit Draw', fmtUsd(shortfallUsd));
    setStat(
      rPay,
      isLeftDebtor ? 'Right Immediate Payout' : 'Left Immediate Payout',
      fmtUsd((isLeftDebtor ? rightCollUsd : leftCollUsd) + reservePaid),
    );
    setStat(
      rFifo,
      fifoQueued > 0 ? `Queued _debts[${isLeftDebtor ? 'Left' : 'Right'}]` : 'Queued FIFO _debts',
      fmtUsd(fifoQueued),
    );
  }

  RC_PRESETS.forEach((p, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 3 ? ' active' : ''}`, p.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      c = p.c; delta = p.delta; lLeft = p.lLeft; lRight = p.lRight; hubReserve = p.hubReserve;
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
