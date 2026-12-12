import { el, makeRangeControl, setStat, svgEl } from './dom.ts';

export function buildQuantizerSimulator(): HTMLElement {
  let rho = 32768;
  let claimedRho = 0;
  const srcNotional = 1000;
  const tgtNotional = 2000;

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'quantizer');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'CLAUSEEVALUATOR.SOL · APPLYPULL INCREMENTAL QUANTIZER'),
    el('span', 'xln-sim-formula', 'Δ_pull = max(0, ⌊V · ρ / 65535⌋ − ⌊V · ρ_claimed / 65535⌋)'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presets = [
    { label: 'ρ = 0 (Unfilled)', r: 0, c: 0 },
    { label: 'ρ = 32767 (49.999% → 499)', r: 32767, c: 0 },
    { label: 'ρ = 32768 (50.001% → 500)', r: 32768, c: 0 },
    { label: 'ρ = 65535 (100% Full)', r: 65535, c: 0 },
    { label: 'Incremental: ρ = 49151 over ρ_claimed = 16384', r: 49151, c: 16384 },
  ];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 76', class: 'xln-sim-svg', role: 'img', 'aria-label': 'WideMath.fill incremental quantization bar' });
  const track = svgEl('rect', { x: '28', y: '22', width: '624', height: '24', fill: '#1f1f23', stroke: '#52525b', 'stroke-width': '1' });
  const claimedBar = svgEl('rect', { x: '28', y: '22', width: '0', height: '24', fill: '#52525b' });
  const fillBar = svgEl('rect', { x: '28', y: '22', width: '312', height: '24', fill: '#f4f4f5' });
  const capLbl = svgEl('text', { x: '340', y: '64', fill: '#d4d4d8', 'font-size': '11', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  svg.append(track, claimedBar, fillBar, capLbl);
  svgWrap.appendChild(svg);

  const controls = el('div', 'xln-sim-controls is-two');
  const cRho = makeRangeControl('Revealed Ratio ρ (uint16)', 0, 65535, 1, rho, (v) => `${v} / 65535`, (v) => { rho = v; render(); });
  const cClaimed = makeRangeControl('Already-Folded ρ_claimed', 0, 65535, 1, claimedRho, (v) => `${v} / 65535`, (v) => { claimedRho = v; render(); });
  controls.append(cRho.wrap, cClaimed.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [sGive, sWant, sClaimed, sPct] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(sGive, sWant, sClaimed, sPct);

  function render(): void {
    cRho.input.value = String(rho);
    cRho.valSpan.textContent = `${rho} / 65535`;
    cClaimed.input.value = String(claimedRho);
    cClaimed.valSpan.textContent = `${claimedRho} / 65535`;

    const prevSrc = Math.floor((srcNotional * claimedRho) / 65535);
    const newSrc = rho > claimedRho ? Math.floor((srcNotional * rho) / 65535) : prevSrc;
    const prevTgt = Math.floor((tgtNotional * claimedRho) / 65535);
    const newTgt = rho > claimedRho ? Math.floor((tgtNotional * rho) / 65535) : prevTgt;
    const incSrc = Math.max(0, newSrc - prevSrc);
    const incTgt = Math.max(0, newTgt - prevTgt);

    const wClaimed = (claimedRho / 65535) * 624;
    const wNew = (Math.max(rho, claimedRho) / 65535) * 624;
    claimedBar.setAttribute('width', wClaimed.toFixed(1));
    fillBar.setAttribute('x', (28 + wClaimed).toFixed(1));
    fillBar.setAttribute('width', Math.max(0, wNew - wClaimed).toFixed(1));

    capLbl.textContent = rho <= claimedRho
      ? `ρ (${rho}) ≤ ρ_claimed (${claimedRho}): zero incremental Pull shift`
      : `Incremental shift: −${incSrc} Source / +${incTgt} Target (folded baseline: ${prevSrc} / ${prevTgt})`;

    setStat(sGive, 'Incremental Source Pull', incSrc === 0 ? '0' : `−${incSrc}`);
    setStat(sWant, 'Incremental Target Pull', incTgt === 0 ? '0' : `+${incTgt}`);
    setStat(sClaimed, 'Already Claimed (Source)', `${prevSrc} / ${srcNotional}`);
    setStat(sPct, 'Revealed Ratio', `${((rho / 65535) * 100).toFixed(3)}%`);
  }

  for (const p of presets) {
    const b = el('button', 'xln-sim-preset', p.label);
    b.type = 'button';
    b.addEventListener('click', () => { rho = p.r; claimedRho = p.c; render(); });
    presetBar.appendChild(b);
  }

  render();
  root.append(head, presetBar, svgWrap, controls, readouts);
  return root;
}
