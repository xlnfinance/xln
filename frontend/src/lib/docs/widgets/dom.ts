import { DEMO_STORY } from '#lib/network3d/timeline/demoStory.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Readonly<Record<string, string>>,
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function parseKeyValues(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim().toLowerCase();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function fmtUsd(n: number): string {
  const abs = Math.abs(Math.round(n)).toLocaleString('en-US');
  return n < 0 ? `−$${abs}` : `$${abs}`;
}

export function setStat(node: HTMLElement, k: string, v: string): void {
  node.textContent = '';
  node.append(el('span', 'stat-v', v), el('span', 'stat-k', k));
}

export interface RangeControl {
  wrap: HTMLElement;
  input: HTMLInputElement;
  valSpan: HTMLSpanElement;
}

export function makeRangeControl(
  label: string,
  min: number,
  max: number,
  step: number,
  init: number,
  formatVal: (v: number) => string,
  onInput: (val: number) => void,
): RangeControl {
  const wrap = el('label', 'xln-sim-slider');
  const top = el('span', 'xln-sim-slider-top');
  const nameSpan = el('span', 'xln-sim-slider-lbl', label);
  const valSpan = el('span', 'xln-sim-slider-val', formatVal(init));
  top.append(nameSpan, valSpan);
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(init);
  input.addEventListener('input', () => onInput(Number(input.value)));
  wrap.append(top, input);
  return { wrap, input, valSpan };
}

export function buildTrailCueCard(cfg: Record<string, string>): HTMLElement {
  const slug = cfg['trail'] ?? 'ahb';
  const chapterIdx = DEMO_STORY.findIndex((c) => c.trail === slug);
  const chapter = chapterIdx >= 0 ? DEMO_STORY[chapterIdx] : DEMO_STORY[0];
  const epNum = String((chapterIdx >= 0 ? chapterIdx : 0) + 1).padStart(2, '0');
  const title = cfg['title'] ?? chapter?.title ?? slug;
  const caption = cfg['caption'] ?? chapter?.see ?? '';

  const card = el('figure', 'xln-trail-cue');
  card.setAttribute('data-trail-cue', slug);

  const info = el('div', 'xln-trail-cue-info');
  info.append(
    el('div', 'xln-trail-cue-kicker', `3D NETWORK EPISODE ${epNum} · DETERMINISTIC TRAIL`),
    el('div', 'xln-trail-cue-title', title),
    el('div', 'xln-trail-cue-desc', caption),
  );

  const actions = el('div', 'xln-trail-cue-actions');
  const dockBtn = el('button', 'xln-cue-btn is-primary', '▶ Play in Corner 3D');
  dockBtn.type = 'button';
  dockBtn.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('xln:docs-open-trail', { detail: { trail: slug, studio: false } }));
  });

  const studioBtn = el('button', 'xln-cue-btn', 'Studio ⤢');
  studioBtn.type = 'button';
  studioBtn.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('xln:docs-open-trail', { detail: { trail: slug, studio: true } }));
  });

  actions.append(dockBtn, studioBtn);
  card.append(info, actions);
  return card;
}
