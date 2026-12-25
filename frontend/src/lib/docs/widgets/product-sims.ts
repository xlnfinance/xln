import { el, fmtUsd, makeRangeControl, setStat, svgEl } from './dom.ts';

export function buildHashLadderSimulator(): HTMLElement {
  const sTarget = 1000;
  const sSource = 1000;
  const sourceWindowSec = 86_400; // Source reveal cutoff: S_source + 1d
  const targetWindowSec = 259_200; // Target finalization window: S_target + 3d
  const eSource = sSource + sourceWindowSec;
  const carryFrom = Math.min(eSource, sTarget + 172_800 + 300);
  const eTarget = sTarget + targetWindowSec;
  const targetNotional = 2000;
  let rho = 39321; // ~60% (0x9999)
  let revealTimeSec = 28_600;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'hashladder-crossj');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'HASHLADDER.SOL & CLAUSEEVALUATOR.SOL · 4-NIBBLE WITNESS & DISPUTE-RELATIVE CLOCKS'),
    el('span', 'xln-sim-formula', 'E_source = S_source + 86,400 s · E_target = S_target + 259,200 s · Target query = ∞'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presets = [
    { label: 'ρ = 0x9999 (60% · Reveal @ 28,600s)', r: 0x9999, t: 28_600 },
    { label: 'ρ = 0xffff (100% Fast-Path · 1 Hash)', r: 0xffff, t: 23_080 },
    { label: 'Source Cutoff t = E_source (87,400s · Valid)', r: 0x8000, t: eSource },
    { label: 'After Source Cutoff t = E_source + 1 (87,401s · Target Still Open)', r: 0x8000, t: eSource + 1 },
  ];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 166', class: 'xln-sim-svg', role: 'img', 'aria-label': 'HashLadder 4-nibble commitment and 86400s cross-J timeline' });

  const nibCells: { rect: SVGRectElement; fill: SVGRectElement; txt: SVGTextElement }[] = [];
  for (let i = 0; i < 4; i++) {
    const x = 28 + i * 158;
    const rect = svgEl('rect', { x: String(x), y: '16', width: '148', height: '42', fill: '#18181b', stroke: '#3f3f46', 'stroke-width': '1' });
    const fill = svgEl('rect', { x: String(x), y: '48', width: '74', height: '10', fill: '#e4e4e7' });
    const txt = svgEl('text', { x: String(x + 74), y: '36', fill: '#fafafa', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
    svg.append(rect, fill, txt);
    nibCells.push({ rect, fill, txt });
  }

  const timelineTrack = svgEl('rect', { x: '28', y: '92', width: '624', height: '24', fill: '#18181b', stroke: '#3f3f46', 'stroke-width': '1' });
  const marginBand = svgEl('rect', { x: '60', y: '92', width: '480', height: '24', fill: '#27272a' });
  const finalityBand = svgEl('rect', { x: '60', y: '92', width: '118', height: '24', fill: '#3f3f46' });
  const dSrcLine = svgEl('line', { x1: '60', y1: '82', x2: '60', y2: '126', stroke: '#fafafa', 'stroke-width': '1.5' });
  const dTgtLine = svgEl('line', { x1: '540', y1: '82', x2: '540', y2: '126', stroke: '#fafafa', 'stroke-width': '1.5' });
  const portMarker = svgEl('line', { x1: '213', y1: '78', x2: '213', y2: '130', stroke: '#ffffff', 'stroke-width': '2.5' });
  const lSrc = svgEl('text', { x: '60', y: '75', fill: '#d4d4d8', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'S=1000s');
  const lTgt = svgEl('text', { x: '540', y: '75', fill: '#d4d4d8', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'E_src=87400s (+1d) · E_tgt=260200s (+3d)');
  const lCaption = svgEl('text', { x: '340', y: '150', fill: '#e4e4e7', 'font-size': '11', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  svg.append(timelineTrack, marginBand, finalityBand, dSrcLine, dTgtLine, portMarker, lSrc, lTgt, lCaption);
  svgWrap.appendChild(svg);

  const controls = el('div', 'xln-sim-controls is-two');
  const cRho = makeRangeControl('Revealed Ratio ρ (uint16)', 1, 65535, 1, rho, (v) => `0x${v.toString(16).padStart(4, '0')} (${v})`, (v) => { rho = v; render(); });
  const cTime = makeRangeControl('Source Reveal Timestamp t', 1000, 94_600, 1, revealTimeSec, (v) => `${v} s`, (v) => { revealTimeSec = v; render(); });
  controls.append(cRho.wrap, cTime.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [sHex, sHashes, sSrcOut, sTgtOut] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(sHex, sHashes, sSrcOut, sTgtOut);

  function render(): void {
    cRho.input.value = String(rho);
    cRho.valSpan.textContent = `0x${rho.toString(16).padStart(4, '0')} (${((rho / 65535) * 100).toFixed(2)}%)`;
    cTime.input.value = String(revealTimeSec);
    cTime.valSpan.textContent = `${revealTimeSec} s`;

    const digits = [(rho >> 12) & 0xf, (rho >> 8) & 0xf, (rho >> 4) & 0xf, rho & 0xf];
    const isFull = rho === 65535;
    let verifyHashes = isFull ? 1 : 0;
    for (let i = 0; i < 4; i++) {
      const d = digits[i] ?? 0;
      if (!isFull) verifyHashes += d;
      const cell = nibCells[i];
      if (cell) {
        cell.fill.setAttribute('width', String((d / 15) * 148));
        cell.txt.textContent = isFull
          ? `d${i}=0xf · fullSecret`
          : `d${i}=0x${d.toString(16)} (${d}) · H^${d}(rev)`;
      }
    }

    const px = Math.min(644, Math.max(28, 60 + ((revealTimeSec - sSource) / sourceWindowSec) * 480));
    portMarker.setAttribute('x1', px.toFixed(1));
    portMarker.setAttribute('x2', px.toFixed(1));
    const sourceTimely = revealTimeSec <= eSource;
    portMarker.setAttribute('stroke', sourceTimely ? '#fafafa' : '#71717a');

    const srcFill = sourceTimely ? Math.floor((1000 * rho) / 65535) : 0;
    const tgtFill = sourceTimely ? Math.floor((targetNotional * rho) / 65535) : 0;
    lCaption.textContent = sourceTimely
      ? `Source reveal t = ${revealTimeSec}s ≤ E_source (${eSource}s): VALID (${eSource - revealTimeSec}s left) · carryFrom=${carryFrom}s · E_target=${eTarget}s`
      : `Source reveal t = ${revealTimeSec}s > E_source (${eSource}s): Source expired (0); Target query remains open-ended (type(uint256).max)`;

    setStat(sHex, 'Big-Endian Nibbles', `0x${digits.map((d) => d.toString(16)).join(' · 0x')}`);
    setStat(sHashes, 'Verifier Keccak Steps', isFull ? '1 (fullHash fast-path)' : `${verifyHashes} + 1 root`);
    setStat(sSrcOut, 'Source Pull (≤ E_src)', sourceTimely ? `−${srcFill} / 1,000` : '0 (Past E_source)');
    setStat(sTgtOut, 'Target Pull (Open Query)', sourceTimely ? `+${tgtFill} / 2,000` : '0 (No Timely Source Reveal)');
  }

  for (const p of presets) {
    const b = el('button', 'xln-sim-preset', p.label);
    b.type = 'button';
    b.addEventListener('click', () => { rho = p.r; revealTimeSec = p.t; render(); });
    presetBar.appendChild(b);
  }

  render();
  root.append(head, presetBar, svgWrap, controls, readouts);
  return root;
}

export function buildTermLoanSimulator(): HTMLElement {
  const principal0 = 10_000;
  const rateBps = 600; // 6.00% over 30d term
  const termDays = 30;
  const lateDays = 15;
  const capDays = termDays + lateDays; // 45d hard cap
  let dayNow = 24;
  let disputeDay = 60; // >=60 means no dispute freeze
  let partialRepayAt15 = 0;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'termloan-accrual');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'LENDING-COVENANT.TS & CLAUSEEVALUATOR.SOL · TERMLOAN ACCRUAL & DISPUTE FREEZE'),
    el('span', 'xln-sim-formula', 'Claim(t) = P + A + ⌊(P · r · e + R) / (10,000 · T)⌋'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presets = [
    { label: 'Maturity Day 30 (No Dispute)', d: 30, s: 60, pay: 0 },
    { label: 'Late Cap Day 52 (Clamped @ Day 45)', d: 52, s: 60, pay: 0 },
    { label: 'Dispute @ Day 18 (Frozen Past t_S)', d: 45, s: 18, pay: 0 },
    { label: '$2,300 Repay @ Day 15 (Interest → Principal)', d: 30, s: 60, pay: 2300 },
  ];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 154', class: 'xln-sim-svg', role: 'img', 'aria-label': 'TermLoan integer accrual curve and dispute freeze' });
  const frame = svgEl('rect', { x: '44', y: '16', width: '604', height: '104', fill: '#18181b', stroke: '#3f3f46', 'stroke-width': '1' });
  const matLine = svgEl('line', { x1: '346', y1: '16', x2: '346', y2: '120', stroke: '#52525b', 'stroke-width': '1', 'stroke-dasharray': '3 3' });
  const capLine = svgEl('line', { x1: '497', y1: '16', x2: '497', y2: '120', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '4 3' });
  const freezeLine = svgEl('line', { x1: '648', y1: '16', x2: '648', y2: '120', stroke: '#fafafa', 'stroke-width': '1.5' });
  const path = svgEl('polyline', { points: '', fill: 'none', stroke: '#f4f4f5', 'stroke-width': '2' });
  const dot = svgEl('circle', { cx: '285', cy: '60', r: '5', fill: '#fafafa', stroke: '#09090b', 'stroke-width': '1.5' });
  const lMat = svgEl('text', { x: '346', y: '134', fill: '#a1a1aa', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'T=30d');
  const lCap = svgEl('text', { x: '497', y: '134', fill: '#d4d4d8', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' }, 'T+T_late=45d');
  const lNote = svgEl('text', { x: '346', y: '149', fill: '#e4e4e7', 'font-size': '10.5', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  svg.append(frame, matLine, capLine, freezeLine, path, dot, lMat, lCap, lNote);
  svgWrap.appendChild(svg);

  const controls = el('div', 'xln-sim-controls');
  const cDay = makeRangeControl('Evaluation Day t', 0, 60, 1, dayNow, (v) => `Day ${v}`, (v) => { dayNow = v; render(); });
  const cFreeze = makeRangeControl('Dispute Start t_S', 1, 60, 1, disputeDay, (v) => (v >= 60 ? 'None (Live)' : `Day ${v}`), (v) => { disputeDay = v; render(); });
  const cPay = makeRangeControl('Partial Repay @ Day 15', 0, 5000, 100, partialRepayAt15, (v) => fmtUsd(v), (v) => { partialRepayAt15 = v; render(); });
  controls.append(cDay.wrap, cFreeze.wrap, cPay.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [sPrin, sInt, sCarry, sClaim] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(sPrin, sInt, sCarry, sClaim);

  function evalAt(day: number): { p: number; interest: number; rem: number; total: number } {
    const effDay = Math.min(day, disputeDay < 60 ? disputeDay : day, capDays);
    const denom = 10_000 * termDays;
    if (partialRepayAt15 <= 0 || effDay < 15) {
      const num = principal0 * rateBps * effDay;
      const interest = Math.floor(num / denom);
      return { p: principal0, interest, rem: num % denom, total: principal0 + interest };
    }
    const num15 = principal0 * rateBps * 15;
    const int15 = Math.floor(num15 / denom);
    const rem15 = num15 % denom;
    const paid = Math.min(partialRepayAt15, principal0 + int15);
    const intPaid = Math.min(paid, int15);
    const pAfter = principal0 - (paid - intPaid);
    const aAfter = int15 - intPaid;
    const num2 = pAfter * rateBps * (effDay - 15) + (pAfter === 0 ? 0 : rem15);
    const interest = aAfter + Math.floor(num2 / denom);
    return { p: pAfter, interest, rem: pAfter === 0 ? 0 : num2 % denom, total: pAfter + interest };
  }

  function render(): void {
    cDay.input.value = String(dayNow);
    cDay.valSpan.textContent = `Day ${dayNow}`;
    cFreeze.input.value = String(disputeDay);
    cFreeze.valSpan.textContent = disputeDay >= 60 ? 'None (Live)' : `Day ${disputeDay}`;
    cPay.input.value = String(partialRepayAt15);
    cPay.valSpan.textContent = fmtUsd(partialRepayAt15);

    const pts: string[] = [];
    for (let d = 0; d <= 60; d++) {
      const st = evalAt(d);
      const x = 44 + (d / 60) * 604;
      const y = 112 - ((st.total - 4800) / (11_000 - 4800)) * 88;
      pts.push(`${x.toFixed(1)},${Math.max(20, Math.min(116, y)).toFixed(1)}`);
    }
    path.setAttribute('points', pts.join(' '));

    const cur = evalAt(dayNow);
    const cx = 44 + (dayNow / 60) * 604;
    const cy = Math.max(20, Math.min(116, 112 - ((cur.total - 4800) / (11_000 - 4800)) * 88));
    dot.setAttribute('cx', cx.toFixed(1));
    dot.setAttribute('cy', cy.toFixed(1));

    const fx = 44 + (Math.min(60, disputeDay) / 60) * 604;
    freezeLine.setAttribute('x1', fx.toFixed(1));
    freezeLine.setAttribute('x2', fx.toFixed(1));
    freezeLine.setAttribute('opacity', disputeDay < 60 ? '1' : '0');

    lNote.textContent = disputeDay < 60 && dayNow > disputeDay
      ? `Frozen at disputeStartTimestamp (Day ${disputeDay}): delaying finalization to Day ${dayNow} adds $0 interest`
      : dayNow > capDays
        ? `Capped at openedAt + T + T_late (Day ${capDays}): zero post-cap compounding`
        : 'Simple integer interest · Partial repayments pay accrued interest first and carry remainder R';

    setStat(sPrin, 'Remaining Principal P', fmtUsd(cur.p));
    setStat(sInt, 'Accrued Whole Interest', fmtUsd(cur.interest));
    setStat(sCarry, 'Carried Numerator R', `${cur.rem.toLocaleString('en-US')} / 300k`);
    setStat(sClaim, 'Executable Claim(t)', fmtUsd(cur.total));
  }

  for (const p of presets) {
    const b = el('button', 'xln-sim-preset', p.label);
    b.type = 'button';
    b.addEventListener('click', () => { dayNow = p.d; disputeDay = p.s; partialRepayAt15 = p.pay; render(); });
    presetBar.appendChild(b);
  }

  render();
  root.append(head, presetBar, svgWrap, controls, readouts);
  return root;
}
