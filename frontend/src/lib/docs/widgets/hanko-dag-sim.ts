import { el, makeRangeControl, setStat, svgEl } from './dom.ts';

interface HankoCase {
  label: string;
  placeholders: number;
  eoaSigs: number;
  erc1271Sigs: number;
  claims: number;
  membersTotal: number;
  signedWeight: number;
  threshold: number;
  shortcut65: boolean;
  orphanRevert: boolean;
  note: string;
}

const pad32 = (n: number): number => Math.ceil(n / 32) * 32;

/**
 * Exact ABI byte length of HankoBytes matching `core/hanko/abi.ts:80-116`
 * (`AbiCoder.encode([HANKO_TYPE], [envelope])`), or 65-byte raw EOA shortcut (`HankoVerifier.sol:78`).
 * Non-empty ERC-1271 entries in `bytes[] memberSignatures` assume standard 65-byte wrapper payloads (`pad32(65) = 96 B`).
 */
function computeHankoWireBytes(c: HankoCase): number {
  if (c.shortcut65) return 65;
  const packedLen = c.eoaSigs * 64 + Math.ceil(c.eoaSigs / 8);
  // Outer tuple offset (32 B) + 4 dynamic field offsets (4 * 32 = 128 B) = 160 B (`core/hanko/abi.ts:106-111`).
  const head = 32 + 128;
  // bytes32[] placeholders: length word (32 B) + P * 32 B.
  const z0 = 32 + 32 * c.placeholders;
  // bytes packedSignatures: length word (32 B) + pad32(64*N + ceil(N/8)).
  const z1 = 32 + pad32(packedLen);
  // HankoClaim[]: length (32 B) + C offsets (32*C) + C*(7*32 head + 2*32 array lengths = 288 B) + 2*32*membersTotal.
  const z2 = 32 + 32 * c.claims + c.claims * 288 + 64 * c.membersTotal;
  // bytes[] memberSignatures (`bytesArrayEnc` in `core/hanko/abi.ts:45-56`):
  // empty `[]` = 32 B; otherwise length (32 B) + P offsets (32*P) + P element length words (32*P) + erc1271 * pad32(65).
  const z3 = 32 + (c.erc1271Sigs > 0 ? 64 * c.placeholders + c.erc1271Sigs * pad32(65) : 0);
  return head + z0 + z1 + z2 + z3;
}

const CASES: readonly HankoCase[] = [
  {
    label: '01 · 1-of-1 Lazy EOA (65 B)',
    placeholders: 0, eoaSigs: 1, erc1271Sigs: 0, claims: 0, membersTotal: 1, signedWeight: 1, threshold: 1,
    shortcut65: true, orphanRevert: false,
    note: 'hankoData.length == 65 bypasses ABI tuple decoding, recovering secp256k1 signer and verifying singleSignerEntityId directly.',
  },
  {
    label: '02 · 3-of-5 Treasury Board',
    placeholders: 2, eoaSigs: 3, erc1271Sigs: 0, claims: 1, membersTotal: 5, signedWeight: 3, threshold: 3,
    shortcut65: false, orphanRevert: false,
    note: '2 non-signing directors sit in Zone 0 (hashed into boardHash, 0 vote weight); 3 signing directors pack into 64*3 + 1 = 193 B.',
  },
  {
    label: '03 · Recursive Holding → Sub B',
    placeholders: 1, eoaSigs: 2, erc1271Sigs: 0, claims: 2, membersTotal: 4, signedWeight: 4, threshold: 3,
    shortcut65: false, orphanRevert: false,
    note: 'Claim #0 proves Subsidiary quorum first (refIndex < claimIndex); Root Claim #1 references Claim #0 acyclically with full reachability.',
  },
  {
    label: '04 · ERC-1271 Contract + EOA',
    placeholders: 1, eoaSigs: 1, erc1271Sigs: 1, claims: 1, membersTotal: 2, signedWeight: 3, threshold: 3,
    shortcut65: false, orphanRevert: false,
    note: 'Zone 0 ERC-1271 contract member (65 B signature payload, 1M gas-capped STATICCALL) contributes weight 2 alongside Zone 1 EOA weight 1.',
  },
  {
    label: '05 · Revert: Unreachable Witness',
    placeholders: 1, eoaSigs: 2, erc1271Sigs: 0, claims: 1, membersTotal: 2, signedWeight: 2, threshold: 2,
    shortcut65: false, orphanRevert: true,
    note: 'HankoVerifier requires every Zone 0, Zone 1, and intermediate Zone 2 entry to be reachable from Root Claim (UnusedHankoPlaceholder).',
  },
];

export function buildHankoDagSimulator(): HTMLElement {
  let state: HankoCase = { ...CASES[2]! };

  const root = el('figure', 'xln-sim-widget');
  root.setAttribute('data-sim-kind', 'hanko-dag');

  const head = el('div', 'xln-sim-head');
  head.append(
    el('span', 'xln-sim-kicker', 'HANKOVERIFIER.SOL · 3-ZONE TOPOLOGICAL QUORUM DAG & ABI BYTE PACKING'),
    el('span', 'xln-sim-formula', '65 B EOA  |  packedSignatures = 64N + ⌈N/8⌉ B (≤ 64 Claims, ≤ 256 Entities, ≤ 1024 Members)'),
  );

  const presetBar = el('div', 'xln-sim-presets');
  const presetBtns: HTMLButtonElement[] = [];

  const svgWrap = el('div', 'xln-sim-svg-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 104', class: 'xln-sim-svg', role: 'img', 'aria-label': 'Hanko 3-zone DAG layout' });

  const b0 = svgEl('rect', { x: '24', y: '20', width: '192', height: '56', fill: '#1b1b20', stroke: '#52525b', 'stroke-width': '1.2' });
  const b1 = svgEl('rect', { x: '244', y: '20', width: '192', height: '56', fill: '#1b1b20', stroke: '#a1a1aa', 'stroke-width': '1.2' });
  const b2 = svgEl('rect', { x: '464', y: '20', width: '192', height: '56', fill: '#f4f4f5', stroke: '#ffffff', 'stroke-width': '1.5' });
  const a01 = svgEl('line', { x1: '216', y1: '48', x2: '244', y2: '48', stroke: '#71717a', 'stroke-width': '1.2' });
  const a12 = svgEl('line', { x1: '436', y1: '48', x2: '464', y2: '48', stroke: '#ffffff', 'stroke-width': '1.5' });

  const t0 = svgEl('text', { x: '120', y: '52', fill: '#d4d4d8', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  const t1 = svgEl('text', { x: '340', y: '52', fill: '#ffffff', 'font-size': '10', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  const t2 = svgEl('text', { x: '560', y: '52', fill: '#000000', 'font-size': '10', 'font-weight': '600', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });
  const foot = svgEl('text', { x: '340', y: '95', fill: '#a1a1aa', 'font-size': '10.2', 'font-family': 'ui-monospace, monospace', 'text-anchor': 'middle' });

  svg.append(b0, b1, b2, a01, a12, t0, t1, t2, foot);
  svgWrap.appendChild(svg);

  const noteEl = el('div', 'xln-sim-note', state.note);

  const controls = el('div', 'xln-sim-controls is-two');
  const cEoa = makeRangeControl('Packed EOA Signers N', 1, 12, 1, state.eoaSigs, (v) => `${v} EOAs`, (v) => {
    const isShortcut = v === 1 && state.shortcut65;
    const nextClaims = isShortcut ? 0 : Math.max(1, state.claims);
    // Exact minimal reachable tree: P Zone-0 leaves + N Zone-1 leaves + (C - 1) intermediate claim refs.
    const nextMembers = isShortcut ? 1 : state.placeholders + v + (nextClaims - 1);
    state = {
      ...state,
      eoaSigs: v,
      claims: nextClaims,
      shortcut65: isShortcut,
      orphanRevert: false,
      membersTotal: nextMembers,
      signedWeight: v + state.erc1271Sigs * 2,
      note: `Custom DAG: ${state.placeholders} Zone 0 placeholders, ${v} packed EOAs (${v * 64 + Math.ceil(v / 8)} B), ${nextClaims} topological HankoClaim${nextClaims > 1 ? 's' : ''} (${nextMembers} reachable member refs).`,
    };
    cClaims.input.min = isShortcut ? '0' : '1';
    cClaims.input.value = String(nextClaims);
    cClaims.valSpan.textContent = `${nextClaims} Claims`;
    for (const b of presetBtns) b.classList.remove('active');
    render();
  });
  const cClaims = makeRangeControl('DAG Claims (≤ 64)', 0, 8, 1, state.claims, (v) => `${v} Claims`, (v) => {
    const clampedClaims = Math.max(1, v);
    const nextMembers = state.placeholders + state.eoaSigs + (clampedClaims - 1);
    state = {
      ...state,
      claims: clampedClaims,
      shortcut65: false,
      orphanRevert: false,
      membersTotal: nextMembers,
      note: `Custom DAG: ${state.placeholders} Zone 0 placeholders, ${state.eoaSigs} packed EOAs, and ${clampedClaims} topological HankoClaim${clampedClaims > 1 ? 's' : ''} (${nextMembers} reachable member refs).`,
    };
    cClaims.input.min = '1';
    cClaims.input.value = String(clampedClaims);
    cClaims.valSpan.textContent = `${clampedClaims} Claims`;
    for (const b of presetBtns) b.classList.remove('active');
    render();
  });
  controls.append(cEoa.wrap, cClaims.wrap);

  const readouts = el('div', 'xln-sim-readouts');
  const [rPacked, rQuorum, rBytes, rVerdict] = [el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat'), el('div', 'xln-sim-stat')];
  readouts.append(rPacked, rQuorum, rBytes, rVerdict);

  function render(): void {
    const packedBytes = state.eoaSigs * 64 + Math.ceil(state.eoaSigs / 8);
    const totalBytes = computeHankoWireBytes(state);
    const quorumOk = state.signedWeight >= state.threshold && !state.orphanRevert;
    b2.setAttribute('fill', quorumOk ? '#f4f4f5' : '#27272a');
    b2.setAttribute('stroke-dasharray', quorumOk ? '' : '4 2');
    t2.setAttribute('fill', quorumOk ? '#000000' : '#ffffff');

    t0.textContent = `Zone 0: ${state.placeholders} placeholder${state.erc1271Sigs ? ` (${state.erc1271Sigs} 1271)` : ''}`;
    t1.textContent = state.shortcut65 ? '65 B raw EOA (r‖s‖v)' : `Zone 1: ${state.eoaSigs} EOAs (${packedBytes} B)`;
    t2.textContent = state.shortcut65 ? 'Shortcut: 1-of-1 Board' : `Zone 2: ${state.claims} HankoClaim DAG`;
    foot.textContent = state.shortcut65
      ? '65-byte raw EOA shortcut (zero ABI tuple overhead)'
      : `Packed R,S,V = ${packedBytes} B (vs ${state.eoaSigs * 65} B raw) · Full ABI HankoBytes = ${totalBytes} B`;
    noteEl.textContent = state.note;

    setStat(rPacked, 'Packed R,S,V Payload', `${packedBytes} B`);
    setStat(rQuorum, 'Weight / Threshold', `${state.signedWeight} / ${state.threshold}`);
    setStat(rBytes, 'Total Wire HankoBytes', `${totalBytes} B`);
    setStat(rVerdict, 'HankoVerifier Result', state.orphanRevert ? 'REVERT (UNUSED)' : quorumOk ? 'VALID QUORUM' : 'BELOW THRESHOLD');
  }

  CASES.forEach((c, idx) => {
    const btn = el('button', `xln-sim-preset${idx === 2 ? ' active' : ''}`, c.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      state = { ...c };
      cEoa.input.value = String(c.eoaSigs); cEoa.valSpan.textContent = `${c.eoaSigs} EOAs`;
      cClaims.input.min = c.shortcut65 ? '0' : '1';
      cClaims.input.value = String(c.claims); cClaims.valSpan.textContent = `${c.claims} Claims`;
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
