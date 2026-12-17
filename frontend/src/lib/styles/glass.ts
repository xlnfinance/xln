/** One device preference across wallet shells. Never part of a vault or runtime frame. */
const KEY = 'xln-ui-glass';

export function readGlass(): number {
  try {
    const value = localStorage.getItem(KEY);
    if (value !== null && /^(?:100|[1-9]?\d)$/.test(value)) return Number(value);
  } catch { /* Storage can be unavailable in a private window. */ }
  return typeof window !== 'undefined' && window.matchMedia?.('(max-width: 600px)').matches ? 0 : 100;
}

export function applyGlass(percent = readGlass()): void {
  const { style } = document.documentElement;
  style.setProperty('--xln-glass-preference', String(percent / 100));
  style.setProperty('--xln-pane-filter', percent === 0 ? 'none' : '');
}

/** Svelte action and React ref. Preview each input, persist only a committed change. */
export function glassSlider(input: HTMLInputElement) {
  const reduced = window.matchMedia('(prefers-reduced-transparency: reduce)');
  const level = input.parentElement?.querySelector('[data-glass-level]');
  let preference = readGlass();
  function render() {
    const value = reduced.matches ? 0 : preference;
    const text = reduced.matches ? 'Opaque by system setting' : value === 0 ? 'Opaque' : `${value}%`;
    input.disabled = reduced.matches;
    input.valueAsNumber = value;
    input.setAttribute('aria-valuetext', text);
    if (level) level.textContent = text;
    applyGlass(preference);
  }
  function preview() {
    preference = input.valueAsNumber;
    render();
  }
  function save() {
    try { localStorage.setItem(KEY, String(preference)); } catch { /* The preview still works. */ }
  }
  render();
  input.addEventListener('input', preview);
  input.addEventListener('change', save);
  reduced.addEventListener('change', render);
  return { destroy() {
    input.removeEventListener('input', preview);
    input.removeEventListener('change', save);
    reduced.removeEventListener('change', render);
  } };
}
