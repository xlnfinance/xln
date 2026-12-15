import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

test('keys, backup and the RPC setting stay reachable before any balance is read', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const guide = spyOn(await import('./guide/Guide'), 'Guide').mockReturnValue(null as never); // It measures the window.
  const { Shell } = await import('./Shell');
  const at = (path: string) =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[path]}>
        <Shell layout={({ children }) => <>{children}</>}><p>screen body</p></Shell>
      </MemoryRouter>,
    );
  for (const path of ['/sovereignty', '/settings']) expect(at(path)).toContain('screen body');
  for (const path of ['/', '/pay', '/move']) expect(at(path)).not.toContain('screen body');
  guide.mockRestore();
});
