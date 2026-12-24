import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createEmptyBatch } from '@xln/core/jurisdiction/machine/batch';
import type { WalletView } from '../runtime/views';

test('a stuck sent batch can be re-sent while a new draft waits behind it', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { PendingBatch } = await import('./PendingBatch');
  const batch = { ...createEmptyBatch(), revealSecrets: [{ transformer: '0x', secret: '0x' }] };
  const render = (jBatchState: unknown) =>
    renderToStaticMarkup(
      <PendingBatch compact wallet={{ entityId: '0x11', signerId: '0x22', names: new Map(), frame: { activeEntity: { core: { jBatchState } } } } as unknown as WalletView} />,
    );
  const both = render({ batch, sentBatch: { batch } });
  expect(both).toContain('Re-send');
  expect(both).toContain('batch-broadcast');
  const partial = render({ batch });
  expect(partial).not.toContain('Re-send');
  expect(partial).toContain('Waiting for account data.');
  expect(partial).toContain('Clear removes everything except the steps of an open dispute.');
  expect(partial.match(/<button[^>]*data-testid="batch-broadcast"[^>]*>/)?.[0]).toContain('disabled');
});
