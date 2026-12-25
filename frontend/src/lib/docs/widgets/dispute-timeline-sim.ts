import { el, makeRangeControl, setStat, svgEl } from './dom.ts';

interface ClockCase {
  label: string;
  isStarter: boolean;
  starterIsLeft: boolean;
  hasPull: boolean;
  hasCounter: boolean;
  wL: number;
  wR: number;
  pullD: number;
  wLR: number;
  note: string;
}

const CASES: readonly ClockCase[] = [
  {
    label: '01 · Non-Starter Reveal-Free (t = S)',
    isStarter: false, starterIsLeft: false, hasPull: false, hasCounter: false, wL: 24, wR: 1, pullD: 0, wLR: 2,
    note: 'Non-starter on a state without Payments and Pulls (no pre-locked counter-proof) may accept it or pass a higher one of the same kind at t = S.',
  },
  {
    label: '02 · Starter Timeout, No Counter (T = 25h)',
    isStarter: true, starterIsLeft: false, hasPull: false, hasCounter: false, wL: 24, wR: 1, pullD: 0, wLR: 2,
    note: 'Starter waits T = S + W_L + W_R (25 h; Left non-starter W_own = 24 h > W_lastResort = 2 h) while non-starter stays silent, then finalizes initial ProofBody.',
  },
  {
    label: '03 · Left Starter, Registered Counter (T + W_R = 26h)',
    isStarter: true, starterIsLeft: true, hasPull: false, hasCounter: true, wL: 24, wR: 1, pullD: 0, wLR: 0.5,
    note: 'Left started (W_L=24h, W_R=1h, W_lastResort=0.5h < W_R): starter finalizing the registered counter-proof waits T + W_R = 26h while Right non-starter may finalize at T = 25h.',
  },
  {
    label: '04 · Reveal Barrier (max(T, D) + 1s)',
    isStarter: false, starterIsLeft: false, hasPull: true, hasCounter: true, wL: 12, wR: 1, pullD: 20, wLR: 2,
    note: 'A winning state with a Payment or Pull waits past max(T=13h, D=20h) + 1s so reveals until D settle before finalization.',
  },
];

export function buildDisputeTimelineSimulator(): HTMLElement {
  let isStarter = true;
  let starterIsLeft = false;
  let hasPull = false;
  let hasCounter = false;
  let wL = 24;
  let wR = 1;
  let pullD = 20;
  let wLastResort = 2;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'dispute-timeline');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'COURT.SOL · FOUR-REGIME DISPUTE CLOCK & WATCHTOWER WINDOW'),
    el('span', 'xln-sim-formula', 'S → T = S + W_L + W_R → max(T, D) + 1s (+ W_nonStarter)'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];

  const toggleBar = el('div', 'xln-sim-presets');
  const bRole = el('button', 'xln-sim-preset', 'Finalizer: Starter');
  const bSide = el('button', 'xln-sim-preset', 'Starter Side: Left');
  const bPull = el('button', 'xln-sim-preset', 'Payments and Pulls: None');
  const bCnt = el('button', 'xln-sim-preset', 'Counter-Proof < T: None');
  for (const b of [bRole, bSide, bPull, bCnt]) b.type = 'button';
  toggleBar.append(bRole, bSide, bPull, bCnt);

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 108', class: 'xln-sim-svg', role: 'img', 'aria-label': 'Court.sol dispute timeline' });

  const axis = svgEl('line', { x1: '36', y1: '52', x2: '644', y2: '52', stroke: '#52525b', 'stroke-width': '2' });
  const wtBand = svgEl('rect', { y: '38', height: '28', fill: '#27272a', stroke: '#a1a1aa', 'stroke-width': '1', 'stroke-dasharray': '2 2' });
  const winBand = svgEl('rect', { y: '44', height: '16', fill: '#f4f4f5' });
  const tickS = svgEl('line', { x1: '36', y1: '30', x2: '36', y2: '74', stroke: '#a1a1aa', 'stroke-width': '1.5' });
  const tickT = svgEl('line', { y1: '30', y2: '74', stroke: '#a1a1aa', 'stroke-width': '1.5' });
  const tickD = svgEl('line', { y1: '30', y2: '74', stroke: '#71717a', 'stroke-width': '1.2', 'stroke-dasharray': '3 2' });
  const pinDot = svgEl('circle', { cy: '52', r: '6', fill: '#ffffff', stroke: '#000000', 'stroke-width': '1.5' });
  const lblS = svgEl('text', { x: '36', y: '90', fill: '#a1a1aa', 'font-size': '10', 'font-family': 'ui-monospace, monospace' }, 'S=0h');
  const lblT = svgEl('text', { y: '90', fill: '#d4d4d8', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  const lblPin = svgEl('text', { y: '20', fill: '#ffffff', 'font-size': '11', 'font-weight': '600', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  svg.append(axis, wtBand, winBand, tickS, tickT, tickD, pinDot, lblS, lblT, lblPin);
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', CASES[1]?.note ?? '');
  let customMode = false;
  const markCustom = (): void => {
    customMode = true;
    for (const b of presetBtns) b.classList.remove('active');
  };

  const controls = el('div', 'xln-sim-controls');
  const sWL = makeRangeControl('Left Window W_L', 1, 24, 1, wL, (v) => `${v} h`, (v) => { wL = v; markCustom(); render(); });
  const sWR = makeRangeControl('Right Window W_R', 1, 24, 1, wR, (v) => `${v} h`, (v) => { wR = v; markCustom(); render(); });
  const sD = makeRangeControl('Last Reveal Deadline D', 0, 36, 1, pullD, (v) => `${v} h`, (v) => { pullD = v; markCustom(); render(); });
  const sWT = makeRangeControl('Watchtower W_lastResort', 0.5, 8, 0.5, wLastResort, (v) => `${v} h`, (v) => { wLastResort = v; markCustom(); render(); });
  controls.append(sWL.wrap, sWR.wrap, sD.wrap, sWT.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rT, rWT, rEarliest, rRule] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rT, rWT, rEarliest, rRule);

  function render(): void {
    const T = wL + wR;
    const wNonStarter = starterIsLeft ? wR : wL;
    // Court._requireWatchtowerWindow enforces the midpoint cap `shared = duration / 2`
    // (odd second goes to the owner) for both pre-T and post-T delegated windows.
    const maxPolicyLR = Math.max(0.5, Math.min(8, Math.floor((T / 2) * 2) / 2, wNonStarter > 0.5 ? wNonStarter - 0.5 : T / 2));
    wLastResort = Math.min(wLastResort, maxPolicyLR);
    if (hasPull && pullD <= 0) pullD = 1;

    bRole.textContent = isStarter ? 'Finalizer: Starter' : 'Finalizer: Non-Starter';
    bSide.textContent = starterIsLeft ? `Starter: Left (W_non=${wR}h)` : `Starter: Right (W_non=${wL}h)`;
    bPull.textContent = hasPull ? `Payments and Pulls: Active (D=${pullD}h)` : 'Payments and Pulls: None';
    bCnt.textContent = hasCounter ? 'Registered Counter < T: Yes' : 'Registered Counter < T: None';
    bRole.classList.toggle('active', isStarter);
    bSide.classList.toggle('active', starterIsLeft);
    bPull.classList.toggle('active', hasPull);
    bCnt.classList.toggle('active', hasCounter);

    sWL.input.value = String(wL); sWL.valSpan.textContent = `${wL} h`;
    sWR.input.value = String(wR); sWR.valSpan.textContent = `${wR} h`;
    sD.input.min = hasPull ? '1' : '0';
    sD.input.value = String(pullD); sD.valSpan.textContent = `${pullD} h`;
    sWT.input.max = String(maxPolicyLR);
    sWT.input.value = String(wLastResort); sWT.valSpan.textContent = `${wLastResort} h`;

    let earliest = T;
    let rule = 'T = S + W_L + W_R (initial proof)';
    if (!hasPull && !isStarter && !hasCounter) {
      earliest = 0; rule = 'S (direct finalize, nothing to reveal)';
    } else if (!hasPull && !isStarter && hasCounter) {
      earliest = T; rule = 'T (non-starter registered counter)';
    } else if (!hasPull && isStarter && hasCounter) {
      earliest = T + wNonStarter; rule = `T + W_${starterIsLeft ? 'R' : 'L'} (registered counter)`;
    } else if (hasPull && !isStarter) {
      earliest = Math.max(T, pullD) + 1 / 3600; rule = 'max(T, D) + 1s';
    } else if (hasPull && isStarter) {
      earliest = Math.max(T, pullD) + 1 / 3600 + wNonStarter; rule = `max(T, D) + 1s + W_${starterIsLeft ? 'R' : 'L'}`;
    }

    const span = Math.max(36, Math.ceil(earliest) + 6, T + wNonStarter + 4);
    const toX = (h: number): number => 36 + (Math.min(span, Math.max(0, h)) / span) * 608;

    const [xT, xWTStart, xD, xEarliest] = [toX(T), toX(T - wLastResort), toX(pullD), toX(earliest)];
    tickT.setAttribute('x1', String(xT)); tickT.setAttribute('x2', String(xT));
    wtBand.setAttribute('x', String(xWTStart)); wtBand.setAttribute('width', String(Math.max(2, xT - xWTStart)));
    tickD.setAttribute('x1', String(xD)); tickD.setAttribute('x2', String(xD));
    tickD.setAttribute('opacity', hasPull ? '1' : '0.2');

    const dispFloor = hasPull ? `${Math.floor(earliest)}h + 1s` : `${earliest}h`;
    winBand.setAttribute('x', String(xEarliest)); winBand.setAttribute('width', String(Math.max(4, 644 - xEarliest)));
    pinDot.setAttribute('cx', String(xEarliest));
    lblT.setAttribute('x', String(xT)); lblT.textContent = `T=${T}h (Tower [${T - wLastResort}..${T}h))`;
    lblPin.setAttribute('x', String(Math.max(125, Math.min(555, xEarliest))));
    lblPin.textContent = `Earliest Finalize: ${dispFloor} (${rule})`;
    if (customMode) {
      noteEl.textContent = `Custom clock: ${isStarter ? 'Starter' : 'Non-Starter'} finalizes at ${dispFloor} via ${rule}; Watchtower rescue window is [${T - wLastResort}h, ${T}h).`;
    }

    setStat(rT, 'Counter Deadline T', `${T} h`);
    setStat(rWT, 'Tower Window', `[${T - wLastResort}h, ${T}h)`);
    setStat(rEarliest, 'Earliest Finalize', dispFloor);
    setStat(rRule, 'Court Floor', rule);
  }

  bRole.addEventListener('click', () => { isStarter = !isStarter; markCustom(); render(); });
  bSide.addEventListener('click', () => { starterIsLeft = !starterIsLeft; markCustom(); render(); });
  bPull.addEventListener('click', () => { hasPull = !hasPull; markCustom(); render(); });
  bCnt.addEventListener('click', () => { hasCounter = !hasCounter; markCustom(); render(); });

  CASES.forEach((c, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 1 ? ' active' : ''}`, c.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      customMode = false;
      isStarter = c.isStarter; starterIsLeft = c.starterIsLeft; hasPull = c.hasPull; hasCounter = c.hasCounter;
      wL = c.wL; wR = c.wR; pullD = c.pullD; wLastResort = c.wLR;
      noteEl.textContent = c.note;
      for (const b of presetBtns) b.classList.remove('active');
      btn.classList.add('active');
      render();
    });
    presetBtns.push(btn);
    presetBar.appendChild(btn);
  });

  render();
  root.append(head, presetBar, toggleBar, svgWrap, noteEl, controls, readouts);
  return root;
}
