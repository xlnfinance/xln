import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createEmptyBatch } from '@xln/core/jurisdiction/machine/batch';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import type { WalletView } from '../runtime/views';

const installBrowser = (): void => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= {
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

test('a stuck sent batch can be re-sent while a new draft waits behind it', async () => {
  installBrowser();
  const { PendingBatch, batchItems } = await import('./PendingBatch');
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
  // The network took another batch instead: re-sending cannot help, only a decision of the person can.
  const replaced = { batch, terminalFailure: { message: 'J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH', failedAt: 1 } };
  for (const quarantined of [render({ batch, sentBatch: replaced }), render({ batch: createEmptyBatch(), sentBatch: replaced })]) {
    expect(quarantined).toContain('another batch of this wallet');
    // The other batch can have done only a part, and a repeated transfer is paid twice.
    expect(quarantined).toContain('signing it again would move that part twice');
    expect(quarantined).toContain('Claim a locked payment');
    expect(quarantined).toContain('batch-sign-again');
    expect(quarantined).toContain('batch-remove-sent');
    expect(quarantined).not.toContain('Re-send');
  }
  // Before signing, the person reads whom each dispute step is against.
  const [first, second, third] = ['11', '22', '33'].map(byte => `0x${byte.repeat(32)}`) as [string, string, string];
  const disputes = {
    ...createEmptyBatch(),
    disputeStarts: [{ counterentity: first }],
    counterDisputes: [{ counterentity: second }],
    disputeFinalizations: [{ counterentity: third }],
  } as unknown as Parameters<typeof batchItems>[0];
  const names = new Map([[first, 'Hub 1'], [second, 'Hub 2']]);
  expect(batchItems(disputes, '0x44', names).map(({ title, detail }) => [title, detail])).toEqual([
    ['Dispute start', 'against Hub 1'],
    ['Dispute answer', 'to Hub 2'],
    ['Dispute finalize', 'with 0x333333…3333'],
  ]);
});

test('a missing fee names the coin of the network, the amount, the reason and the dispute deadline', async () => {
  installBrowser();
  const { FailedSwapClaimView, GasNoticeView } = await import('./GasNotice');
  const render = (chainId: number, paidBy: 'batch' | 'signer', change: Partial<JGasCheck>) => {
    const data: JGasCheck = { native: 0n, needed: 0n, sponsored: false, chainError: null, failure: null, deadline: null, failedReveals: [], ...change };
    return renderToStaticMarkup(
      <MemoryRouter><GasNoticeView read={{ data, error: null }} entityId="0x11" chainId={chainId} network="Here" paidBy={paidBy} /></MemoryRouter>,
    );
  };
  const failure = { message: 'insufficient funds for gas', failedAt: 1, final: false, refused: false };
  const tron = render(728126428, 'batch', { native: 5_000_000n, needed: 30_000_000n, failure, deadline: (Date.now() + 60_000) as JGasCheck['deadline'] });
  expect(tron).toContain('You have 5 TRX on Here');
  expect(tron).toContain('add at least 25 TRX');
  expect(tron).toContain('did not go through');
  expect(tron).toContain('The answer or claim in this batch must reach the network before');
  // After a final refusal nothing sends the batch again, so the notice must not promise it.
  const refused = render(1, 'batch', { failure: { ...failure, final: true } });
  expect(refused).toContain('The network refused this batch');
  expect(refused).not.toContain('tries again');
  // A no of the contract can last for ever, and everything else waits behind it.
  expect(render(1, 'batch', { failure: { ...failure, message: 'staticCall revert: E4()', refused: true } })).toContain('If it never passes, remove it');
  expect(tron.replaceAll('(ETH, or TRX on Tron)', '')).not.toContain('ETH');
  const empty = render(1, 'batch', { needed: 10n ** 15n });
  expect(empty).toContain('You have no ETH on Here');
  expect(empty).toContain('about 0.001 ETH');
  // Another key pays for a batch on a local test network, but never for a copied swap proof.
  expect(render(1, 'batch', { needed: 10n ** 15n, sponsored: true })).toBe('');
  expect(render(1, 'signer', { needed: 10n ** 15n, sponsored: true })).toContain('gas-warning');
  expect(render(1, 'signer', { native: null, needed: null, chainError: 'J_GAS_NETWORK_SILENT' })).toContain('could not be compared');
  expect(render(1, 'signer', { native: 10n ** 15n, needed: 10n ** 15n })).toBe('');
  // The proof of a swap is asked for only while it still counts.
  const claim = (deadline: number) => renderToStaticMarkup(
    <FailedSwapClaimView network="There" claim={{ orderId: 'swap', message: 'insufficient funds', deadline: deadline as JGasCheck['failedReveals'][number]['deadline'] }} />,
  );
  expect(claim(Date.now() + 60_000)).toContain('It must arrive there before');
  expect(claim(Date.now() - 60_000)).toContain('The time for it ended at');
  expect(claim(Date.now() - 60_000)).not.toContain('It must arrive there before');
});
