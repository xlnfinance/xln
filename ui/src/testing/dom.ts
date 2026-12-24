/** The few browser objects that a screen touches when a unit test renders it to text. */
export function prepareDom(): void {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  // Another test file of the same run may have made the document without it.
  (g['document'] as { querySelectorAll?: unknown }).querySelectorAll ??= () => [];
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
}
