import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createEmptyBatch, initJBatch } from '@xln/core/jurisdiction/machine/batch';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import type { WalletView } from '../runtime/views';

const installBrowser = (): void => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['document'] ??= { querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
    head: { appendChild: () => {} },
    querySelector: () => null,
    createElement: () => ({ rel: '', href: '' }),
  };
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

test('a stuck sent batch can be re-sent while a new draft waits behind it', async () => {
  installBrowser();
  const { PendingBatch, batchItems, withdrawnNote } = await import('./PendingBatch');
  const { useApp } = await import('../runtime/store');
  const { tokenCatalog } = useApp.getState();
  useApp.setState({ tokenCatalog: [
    { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
    { tokenId: asTokenId(3), symbol: 'USDT', name: 'Tether USD', decimals: asTokenDecimals(6) },
  ] });
  const batch = { ...createEmptyBatch(), revealSecrets: [{ transformer: '0x', secret: '0x' }] };
  const render = (jBatchState: unknown) =>
    renderToStaticMarkup(
      <MemoryRouter><PendingBatch wallet={{ entityId: '0x11', signerId: '0x22', names: new Map(), accounts: [], frame: { activeEntity: { core: { jBatchState } } } } as unknown as WalletView} /></MemoryRouter>,
    );
  const both = render({ batch, sentBatch: { batch } });
  expect(both).toContain('Re-send');
  expect(both).toContain('batch-broadcast');
  // What the person has signed stays in sight until it leaves, and nothing promises that the unsigned rest follows it.
  const signed = { ...createEmptyBatch(), reserveToReserve: [{ receivingEntity: '0x33', tokenId: 1, amount: 1_000_000n }] };
  const waiting = render({ batch: signed, sentBatch: { batch }, recoveryBatches: [signed], autoBroadcastDraft: true });
  expect(waiting).toContain('1 operation signed');
  expect(waiting).toContain('You can sign or remove these once the Jurisdiction confirms the ones above.');
  // A move that came back says why it asks for a signature again. One that the person took away says nothing.
  const other = { ...createEmptyBatch(), reserveToReserve: [{ receivingEntity: '0x33', tokenId: 1, amount: 2_000_000n }] };
  const priced = { batch: signed, feeOverrides: { maxFeePerGasWei: '30' } };
  expect(render({ batch: signed, supersededBatches: [priced] })).toContain('The Jurisdiction did not carry this out at the price that you chose.');
  const different = { ...signed, reserveToReserve: [{ receivingEntity: '0x33', tokenId: 1, amount: 1_004_900n }] };
  expect(render({ batch: different, supersededBatches: [priced] })).not.toContain('batch-withdrawn');
  expect(render({ batch: other, supersededBatches: [priced] })).not.toContain('batch-withdrawn');
  expect(render({ batch: signed, supersededBatches: [{ batch: signed }] })).not.toContain('batch-withdrawn');
  expect(render({ batch: signed, sentBatch: { batch }, supersededBatches: [priced] })).not.toContain('batch-withdrawn');
  const note = (perUnit: bigint) => withdrawnNote(priced as unknown as Parameters<typeof withdrawnNote>[0], signed as unknown as Parameters<typeof withdrawnNote>[1],
    { units: 1n, later: [], perUnit, tip: 2n, highest: null }, { entityId: '0x11', names: new Map(), accounts: [] });
  expect(note(80n)).toContain('The Jurisdiction is dearer than the price that you chose, so nothing was carried out.');
  expect(note(40n)).toContain('The Jurisdiction did not carry this out');
  const partial = render({ batch });
  expect(partial).not.toContain('Re-send');
  expect(partial).toContain('Waiting for account data.');
  expect(partial).toContain('Remove all');
  expect(partial).toContain('Remove all removes everything except the steps of an open dispute.');
  expect(partial.match(/<button[^>]*data-testid="batch-broadcast"[^>]*>/)?.[0]).toContain('disabled');
  // The Jurisdiction took another batch instead: re-sending cannot help, only a decision of the person can.
  const replaced = { batch, terminalFailure: { message: 'J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH', failedAt: 1 } };
  for (const quarantined of [render({ batch, sentBatch: replaced }), render({ batch: createEmptyBatch(), sentBatch: replaced })]) {
    expect(quarantined).toContain('another J-batch of this wallet');
    // The other batch can have done only a part, and a repeated transfer is paid twice.
    expect(quarantined).toContain('signing it again would move that part twice');
    expect(quarantined).toContain('Claim a locked payment');
    expect(quarantined).toContain('batch-sign-again');
    expect(quarantined).toContain('Checking the Foundation fee');
    expect(quarantined.match(/<button[^>]*data-testid="batch-sign-again"[^>]*>/)?.[0]).toContain('disabled');
    expect(quarantined).toContain('batch-remove-sent');
    expect(quarantined).not.toContain('Re-send');
  }
  const editable = render({ batch: createEmptyBatch(), sentBatch: { ...priced, terminalFailure: replaced.terminalFailure } });
  expect(editable).toContain('Return to draft');
  // Before signing, the person reads whom each dispute step is against.
  const [first, second, third] = ['11', '22', '33'].map(byte => `0x${byte.repeat(32)}`) as [string, string, string];
  const disputes = {
    ...createEmptyBatch(),
    disputeStarts: [{ counterentity: first }],
    counterDisputes: [{ counterentity: second }],
    disputeFinalizations: [{ counterentity: third }],
  } as unknown as Parameters<typeof batchItems>[0];
  const names = new Map([[first, 'Hub 1'], [second, 'Hub 2']]);
  const self = `0x${'44'.repeat(32)}`;
  const accounts = [{ counterpartyId: first, doc: { state: {} }, tokens: [{ tokenId: 1, signed: 5_000_000n, derived: { outPeerCredit: 0n } }, { tokenId: 3, signed: -2_000_000n }] }] as unknown as WalletView['accounts'];
  const wallet = { entityId: self, names, accounts };
  const [start, answer, end] = batchItems(disputes, wallet);
  expect([start, answer, end].map(item => `${item?.act} ${item?.how}`)).toEqual([
    'Start a dispute with Hub 1', 'Answer the dispute with Hub 2 with the newer balance that you both signed', `End the dispute with ${third} and pay out`]);
  expect(start?.notes.slice(1)).toEqual(['Your balance there: 5.00 USDC', 'You owe there: 2.00 USDT']);
  // Both sides read the same settlement: money that changes its place, and a payment inside it.
  const settlement = (leftEntity: string, rightEntity: string) => ({
    ...createEmptyBatch(),
    settlements: [{ leftEntity, rightEntity, sig: '0x', nonce: 1, forgiveDebts: [], diffs: [{ tokenId: 1, leftDiff: 3_000_000n, rightDiff: 0n, collateralDiff: -3_000_000n, ondeltaDiff: -5_000_000n }] }],
  });
  expect(batchItems(settlement(self, first), wallet)[0]?.notes).toEqual(['3.00 USDC comes to your Reserve', 'You pay Hub 1 2.00 USDC']);
  expect(batchItems(settlement(first, self), wallet)[0]?.notes).toEqual(['3.00 USDC goes to the Reserve of Hub 1', 'Hub 1 pays you 2.00 USDC']);
  useApp.setState({ tokenCatalog });
});

test('signers and board voters see exact batch amounts even before token metadata arrives', async () => {
  installBrowser();
  const { batchItems, batchWords } = await import('./PendingBatch');
  const { useApp } = await import('../runtime/store');
  const { tokenCatalog } = useApp.getState();
  const wallet = { entityId: '0x' + '11'.repeat(32), names: new Map<string, string>(), accounts: [] };
  const batch = createEmptyBatch();
  batch.reserveToReserve.push({ receivingEntity: '0x' + '33'.repeat(32), tokenId: 1, amount: 1_004_900n });
  try {
    useApp.setState({ tokenCatalog: [] });
    expect(batchItems(batch, wallet)[0]?.act).toBe('Send 1004900 base units of token #1');
    expect(batchWords(batch, wallet)).toContain('1004900 base units of token #1');
    useApp.setState({ tokenCatalog: [
      { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
    ] });
    expect(batchItems(batch, wallet)[0]?.act).toBe('Send 1.0049 USDC');
    expect(batchWords(batch, wallet)).toContain('Send 1.0049 USDC');
  } finally {
    useApp.setState({ tokenCatalog });
  }
});

test('retry checks the sent transfer against live debt while the previous fee quote is stale', async () => {
  installBrowser();
  const { PendingBatch, currentFoundationFee, currentReserveIssue } = await import('./PendingBatch');
  const { projectPendingBatchReserves } = await import('@xln/frontend/lib/components/Entity/move/pending-batch');
  const entityId = '0x' + '11'.repeat(32);
  const batch = createEmptyBatch();
  batch.reserveToReserve.push({ receivingEntity: '0x' + '33'.repeat(32), tokenId: 1, amount: 1n });
  const sentBatch = {
    batch, batchHash: '0x' + '44'.repeat(32),
    terminalFailure: { message: 'J_BATCH_NONCE_CONSUMED_BY_DIFFERENT_HASH', failedAt: 1 },
  };
  const reserves = new Map([[1, 10n]]);
  const outgoing = new Map([[2, 1n]]);
  const sent = projectPendingBatchReserves({ entityId, batch, onchainReserves: reserves, openDebtByToken: outgoing });
  expect(sent.issue?.blockedByActiveDebt).toBe(true);
  const stale = { entityId, height: 9, estimate: null, reserveIssue: 'active-debt' as const };
  expect(currentFoundationFee(stale, entityId, 10)).toBe('pending');
  expect(currentReserveIssue(stale, entityId, 10)).toBeUndefined();

  // No usable quote. A new, empty draft cannot prove the sent transfer is safe to retry.
  const render = () => {
    const core = { height: 10, reserves, debtTotals: { outgoing }, jBatchState: { batch: createEmptyBatch(), sentBatch } };
    const wallet = { entityId, signerId: '0x22', names: new Map(), accounts: [], frame: { activeEntity: { core } } };
    return renderToStaticMarkup(<MemoryRouter><PendingBatch wallet={wallet as unknown as WalletView} /></MemoryRouter>);
  };
  const waiting = render();
  expect(waiting).toContain('batch-sign-again');
  expect(waiting).toContain('unpaid debt');
  outgoing.clear();
  expect(render()).not.toContain('unpaid debt');
});

test('a missing fee names the coin of the network, the amount, the reason and the dispute deadline', async () => {
  installBrowser();
  const { FailedSwapClaimView, GasNoticeView } = await import('./GasNotice');
  const render = (chainId: number, paidBy: 'batch' | 'signer', change: Partial<JGasCheck>) => {
    const data: JGasCheck = { native: 0n, needed: 0n, price: null, sponsored: false, chainError: null, failure: null, deadline: null, failedReveals: [], awaitedEnds: [], ...change };
    return renderToStaticMarkup(
      <MemoryRouter><GasNoticeView read={{ data, error: null }} entityId="0x11" chainId={chainId} depository={undefined} network="Here" paidBy={paidBy} /></MemoryRouter>,
    );
  };
  const failure = { message: 'insufficient funds for gas', failedAt: 1, final: false, refused: false, signed: true };
  const tron = render(728126428, 'batch', { native: 5_000_000n, needed: 30_000_000n, failure, deadline: (Date.now() + 60_000) as JGasCheck['deadline'] });
  expect(tron).toContain('You have 5 TRX on Here');
  expect(tron).toContain('add at least 25 TRX');
  expect(tron).toContain('did not go through');
  expect(tron).toContain('The answer or claim in this J-batch must reach the Jurisdiction before');
  // After a final refusal nothing sends the batch again, so the notice must not promise it.
  const refused = render(1, 'batch', { failure: { ...failure, final: true } });
  expect(refused).toContain('The Jurisdiction refused this J-batch');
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
  // The end of a dispute that waits for the result of a swap did not fail, and the text says what holds the J-batch.
  const waits = render(1, 'batch', { failure: { ...failure, message: 'RSCORE_J_RPC:DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:swap' } });
  expect(waits).toContain('The whole J-batch waits');
  // The words of `ErrorText` for this code (frontend/src/lib/utils/ui/walletError.ts).
  expect(waits).toContain('so its end waits');
  expect(waits).toContain('sign again: that step then goes first');
  expect(waits).not.toContain('did not go through');
  // The contract reads the proof when the dispute ends, so the text is the same before and after the earliest end.
  const claim = (deadline: number) => renderToStaticMarkup(
    <FailedSwapClaimView network="There" claim={{ orderId: 'swap', message: 'insufficient funds', deadline: deadline as JGasCheck['failedReveals'][number]['deadline'] }} />,
  );
  for (const shift of [60_000, -60_000]) {
    expect(claim(Date.now() + shift)).toContain('It counts as long as the dispute there is open.');
    expect(claim(Date.now() + shift)).toContain('at the earliest');
  }
});

test('the menu names what the J-batch waits for, and a refusal of the network comes first', async () => {
  installBrowser();
  const { batchMark } = await import('./PendingBatch');
  const batch = { ...createEmptyBatch(), revealSecrets: [{ transformer: '0x', secret: '0x' }] };
  const state = (value: object) => value as Parameters<typeof batchMark>[0];
  const failure = { message: 'E4()', failedAt: 1, final: false, refused: true, signed: true };
  expect(batchMark(undefined, null)).toBeNull();
  expect(batchMark(state({ batch }), null)).toEqual({ text: '1 to sign', acts: true });
  expect(batchMark(state({ batch: createEmptyBatch(), sentBatch: { batch } }), null)).toEqual({ text: 'sending', acts: false });
  expect(batchMark(state({ batch: createEmptyBatch(), sentBatch: { batch } }), { ...failure, refused: false, message: 'DISPUTE_FINALIZATION_AWAITING_OWN_REVEAL:swap' }))
    .toEqual({ text: 'waiting', acts: false });
  expect(batchMark(state({ batch, sentBatch: { batch } }), failure)).toEqual({ text: 'refused', acts: true });
  expect(batchMark(state({ batch, sentBatch: { batch, terminalFailure: failure } }), null)).toEqual({ text: 'refused', acts: true });
});

test('a J-batch that waits here is never called sent', async () => {
  installBrowser();
  const { heldBatch } = await import('./PendingBatch');
  expect(heldBatch(false, 'Ethereum')).toEqual({ title: 'waiting in this wallet', note: 'It has not left this wallet, so Ethereum does not have it yet.', act: 'Try now' });
  expect(heldBatch(true, 'Ethereum').note).toContain('An earlier copy may have reached Ethereum');
});

test('the Foundation quote shows exact net amounts only on its own draft', async () => {
  installBrowser();
  const { currentFoundationFee, currentReserveIssue, feeReserveWarning, FoundationFee } = await import('./PendingBatch');
  const beforeSend: Pick<JGasCheck, 'foundationFee' | 'sentFoundationFee'> = {
    foundationFee: { entityId: 'payer', height: 10, estimate: null },
  };
  expect(currentFoundationFee(beforeSend.sentFoundationFee, 'payer', 11)).toBe('pending');
  expect(currentFoundationFee(beforeSend.foundationFee, 'payer', 11)).toBe('pending');
  expect(currentFoundationFee({ entityId: 'payer', height: 9, estimate: null }, 'payer', 9)).toBeNull();
  const freeButBlocked = { entityId: 'payer', height: 9, estimate: null, reserveIssue: 'active-debt' as const };
  expect(feeReserveWarning(null, currentReserveIssue(freeButBlocked, 'payer', 9))).toContain('unpaid debt');
  expect(feeReserveWarning('unavailable', currentReserveIssue({ ...freeButBlocked, reserveIssue: 'reserve' }, 'payer', 9))).toContain('revert');
  expect(feeReserveWarning(null, currentReserveIssue(freeButBlocked, 'other', 9))).toBeNull();
  expect(feeReserveWarning(null, currentReserveIssue(freeButBlocked, 'payer', 10))).toBeNull();
  const catalog = [
    { tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) },
    { tokenId: asTokenId(3), symbol: 'USDT', name: 'Tether USD', decimals: asTokenDecimals(6) },
  ];
  const estimate = {
    tokenId: 1, amount: 10_001n, insufficient: false,
    changes: [{ tokenId: 3, delta: -1_000_000n }, { tokenId: 1, delta: -10_001n }],
  };
  const quote = { entityId: 'payer', height: 9, estimate };
  expect(feeReserveWarning({ ...estimate, blocked: 'active-debt' })).toContain('unpaid debt');
  expect(feeReserveWarning({ ...estimate, insufficient: true })).toContain('Foundation fee');
  const html = renderToStaticMarkup(<FoundationFee catalog={catalog} fee={currentFoundationFee(quote, 'payer', 9)} />);
  expect(html).toContain('0.010001 USDC');
  expect(html).toContain('1.00 USDT');
  const scheduled = {
    ...estimate, tokenId: 0, amount: 0n,
    upcoming: { tokenId: 3, amount: 21_000n, effectiveAtMs: Date.parse('2030-01-01T12:34:59Z'), insufficient: true },
  };
  const changing = renderToStaticMarkup(<FoundationFee catalog={catalog} fee={scheduled} />);
  expect(changing).toContain('cannot cover the scheduled fee');
  expect(feeReserveWarning(scheduled)).toBeNull();
  expect(html).not.toContain('cannot cover the scheduled fee');
  expect(changing).toContain('0.021 USDT');
  expect(changing).toContain('2030-01-01 12:34:59 UTC');
  expect(changing).not.toContain('token #0');
  const unknown = renderToStaticMarkup(<FoundationFee catalog={[]} fee={estimate} />);
  expect(unknown).toContain('10001 base units of token #1');
  expect(unknown).not.toContain('USDC');
  for (const stale of [currentFoundationFee(quote, 'payer', 10), currentFoundationFee(quote, 'other', 9)] as const) {
    const text = renderToStaticMarkup(<FoundationFee catalog={catalog} fee={stale} />);
    expect(stale).toBe('pending');
    expect(text).toContain('Checking the Foundation fee');
    expect(text).not.toContain('0.010001');
  }
  expect(renderToStaticMarkup(<FoundationFee catalog={catalog} fee="unavailable" />)).toContain('unconfirmed');
  expect(renderToStaticMarkup(<FoundationFee catalog={catalog} fee={null} />)).toBe('');
});

test('the local preview closes flash credit at the call boundary even without a current gas response', async () => {
  const { projectPendingBatchReserves } = await import('@xln/frontend/lib/components/Entity/move/pending-batch');
  const entityId = '0x' + '11'.repeat(32);
  const peer = '0x' + '22'.repeat(32);
  const batch = createEmptyBatch();
  batch.reserveToReserve = Array.from({ length: 50 }, () => ({ receivingEntity: peer, amount: 1n, tokenId: 1 }));
  batch.collateralToReserve.push({ counterparty: peer, amount: 1n, tokenId: 1, nonce: 1, sig: '0x' });
  const preview = (balance: bigint) => projectPendingBatchReserves({
    entityId, batch, onchainReserves: new Map([[1, balance]]), openDebtByToken: new Map(),
  });
  expect(preview(49n).issue).toMatchObject({ tokenId: 1, failureMode: 'batchRevert' });
  expect(preview(50n).issue).toBeNull();
  expect(preview(50n).reserveDelta(1)).toBe(-49n);
  expect(batch.reserveToReserve).toHaveLength(50);
  batch.reserveToReserve.pop();
  expect(preview(48n).issue).toBeNull();
});

const signed = { ...createEmptyBatch(), reserveToReserve: [{ receivingEntity: '0x33', tokenId: 1, amount: 1n }] };
const queue = { ...initJBatch(), recoveryBatches: [signed] };
const wallet = {
  entityId: '0x11', signerId: '0x22', names: new Map(), accounts: [],
  frame: { activeEntity: { core: { height: 3, jBatchState: queue } } },
} as unknown as WalletView;

test('the menu distinguishes work already signed from an empty queue or an editable draft', async () => {
  installBrowser();
  const { batchMark } = await import('./PendingBatch');
  expect(batchMark(initJBatch(), null)).toBeNull();
  expect(batchMark({ ...queue, batch: signed }, null)).toEqual({ text: '1 to sign', acts: true });
  expect(batchMark(queue, null)).toEqual({ text: 'signed', acts: false });
});

test('the home screen links to the signed queue before the next automatic broadcast', async () => {
  installBrowser();
  const { BatchStrip } = await import('./home/BatchStrip');
  const html = renderToStaticMarkup(<MemoryRouter><BatchStrip wallet={wallet} /></MemoryRouter>);
  expect(html).toContain('home-batch-open');
  expect(html).toContain('1 operation signed');
});

test('signed work alone stays visible with a fee check and no draft or resend controls', async () => {
  installBrowser();
  const { PendingBatch } = await import('./PendingBatch');
  const html = renderToStaticMarkup(<MemoryRouter><PendingBatch wallet={wallet} /></MemoryRouter>);
  expect(html).toContain('data-mode="signed"');
  expect(html).toContain('1 operation signed');
  expect(html).toContain('Checking the Foundation fee');
  expect(html).not.toContain('confirms what is above');
  for (const action of ['batch-add', 'batch-broadcast', 'batch-clear', 'batch-sign-again', 'Re-send']) {
    expect(html).not.toContain(action);
  }
});

test('a short draft does not imply a free signed transfer batch, and signing stays available', async () => {
  installBrowser();
  const { PendingBatch } = await import('./PendingBatch');
  const paid = { ...signed, reserveToReserve: Array.from({ length: 6 }, () => ({ receivingEntity: '0x33', tokenId: 1, amount: 1n })) };
  const jBatchState = { ...initJBatch(), batch: signed, recoveryBatches: [paid] };
  const mixed = { ...wallet, frame: { activeEntity: { core: { height: 3, jBatchState } } } } as unknown as WalletView;
  const html = renderToStaticMarkup(<MemoryRouter><PendingBatch wallet={mixed} /></MemoryRouter>);
  expect(html).toContain('6 operations signed');
  expect(html).toContain('1 operation to sign');
  expect(html).toContain('batch-broadcast');
  expect(html).toContain('batch-add');
  expect(html).toContain('The Foundation fee for the first signed transaction is unconfirmed.');
  expect(html).toContain('Earlier transfers and fees can change your available Reserve.');
});

test('mixed queues use the current unit once and show only the next network cost', async () => {
  installBrowser();
  const { walletBatchState } = await import('./PendingBatch');
  const owner = '0x' + '11'.repeat(32);
  const peer = '0x' + '22'.repeat(32);
  const paid = { ...createEmptyBatch(), reserveToReserve: Array.from({ length: 6 }, () => ({ receivingEntity: peer, tokenId: 1, amount: 1n })) };
  const state = { ...initJBatch(), batch: paid, recoveryBatches: [paid, paid] };
  const { foundationDraft, projectFoundationPrice } = await import('@xln/core/runtime/j-submit/gas/foundation-fee');
  const draft = foundationDraft({ entityId: owner, height: 3, reserves: new Map([[1, 30n]]) }, paid);
  if (!draft) throw new Error('SIGNED_QUEUE_MISSING_DRAFT');
  const config = { feeTokenId: 1n, feeAmount: 2n, pendingTokenId: 0n, pendingAmount: 0n, effectiveAt: 0n };
  const quote = { entityId: owner, height: 3, ...projectFoundationPrice(draft, config, 1n) };
  const price = { units: 12n, later: [7n, 5n], perUnit: 3n, tip: 1n, highest: null };
  const costs = (height: number, entityId = owner) => ({ entityId, height, quote, price });
  expect(walletBatchState(state, costs(3))).toMatchObject({
    queuedFee: { tokenId: 1, amount: 2n }, price: { ...price, later: [] },
  });
  expect(walletBatchState(state, costs(4))).toMatchObject({ queuedFee: 'unavailable' });
  expect(walletBatchState(state, costs(3, peer))).toMatchObject({ queuedFee: 'unavailable' });
  expect(walletBatchState({ ...state, recoveryBatches: [signed] }, costs(3))).toMatchObject({ queuedFee: null });
  expect(walletBatchState({ ...state, recoveryBatches: [] }, costs(3))).toMatchObject({ price });
  expect(price.later).toEqual([7n, 5n]);
});

test('the home strip counts a collateral row once and still lists every pair', async () => {
  installBrowser();
  const { BatchStrip } = await import('./home/BatchStrip');
  const collateral = createEmptyBatch();
  const pairs = Array.from({ length: 6 }, (_, index) => ({ entity: '0x' + (index + 40), amount: 1n }));
  collateral.reserveToCollateral.push({ receivingEntity: wallet.entityId, tokenId: 1, pairs });
  for (const jBatchState of [{ ...initJBatch(), batch: collateral }, { ...initJBatch(), recoveryBatches: [collateral] }]) {
    const view = { ...wallet, frame: { activeEntity: { core: { jBatchState } } } } as unknown as WalletView;
    const html = renderToStaticMarkup(<MemoryRouter><BatchStrip wallet={view} /></MemoryRouter>);
    expect(html).toContain('1 operation ');
    expect(html).not.toContain('6 operations');
    for (const pair of pairs) expect(html).toContain(pair.entity);
  }
});

test('the mixed coverage notice belongs to this entity and height and does not refuse the draft', async () => {
  installBrowser();
  const { walletBatchState, feeReserveWarning } = await import('./PendingBatch');
  const owner = '0x' + '11'.repeat(32);
  const paid = { ...signed, reserveToReserve: Array.from({ length: 6 }, () => ({ receivingEntity: '0x33', tokenId: 1, amount: 1n })) };
  const state = { ...initJBatch(), batch: signed, recoveryBatches: [paid] };
  const coverage = { tokenId: 1, signedAmount: 2n, draftAmount: 0n, covered: false };
  const quote = { entityId: owner, height: 3, estimate: null, unit: { tokenId: 1, amount: 2n }, queue: coverage };
  const costs = { entityId: owner, height: 3, price: null, quote };
  expect(walletBatchState(state, costs).coverage).toEqual(coverage);
  expect(walletBatchState(state, { ...costs, height: 4 }).coverage).toBeUndefined();
  expect(walletBatchState(state, { ...costs, entityId: 'other' }).coverage).toBeUndefined();
  expect(feeReserveWarning(quote.estimate)).toBeNull();
});

test('the debt estimate stays visible once across signed transfers and a draft', async () => {
  installBrowser();
  const { PendingBatch } = await import('./PendingBatch');
  const { addr, entity, makeJurisdiction, makeState } = await import('../../../core/__tests__/helpers/cross-j');
  const { applyDebtCreated } = await import('../../../core/entity/tx/j-events-observations/debt');
  const { projectEntityCoreDoc } = await import('../../../core/node/storage/read/projections');
  const { compactEntityCoreForRemote } = await import('../../../core/node/api/runtime-adapter/read/compact-view');
  const debtor = entity('11');
  const creditor = entity('22');
  const state = makeState(debtor, addr('33'), makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
  state.reserves.set(1, 9n);
  applyDebtCreated(state, {
    type: 'DebtCreated', blockNumber: 34,
    data: { debtor, creditor, tokenId: 1, amount: '1', debtIndex: 33, debtSeq: '34' },
  });
  const row = { receivingEntity: creditor, tokenId: 1, amount: 1n };
  const waiting = { ...createEmptyBatch(), reserveToReserve: Array.from({ length: 6 }, () => row) };
  const render = (draft: boolean, recovery: boolean) => {
    state.jBatchState = initJBatch();
    if (draft) state.jBatchState.batch.reserveToReserve.push(row);
    if (recovery) state.jBatchState.recoveryBatches = [waiting];
    const core = compactEntityCoreForRemote(projectEntityCoreDoc(state));
    const current = { ...wallet, entityId: debtor, frame: { activeEntity: { core } } } as unknown as WalletView;
    return renderToStaticMarkup(<MemoryRouter><PendingBatch wallet={current} /></MemoryRouter>);
  };
  for (const html of [render(true, false), render(false, true), render(true, true)]) {
    expect(html.match(/data-testid="batch-debt-estimate"/g) ?? []).toHaveLength(1);
    expect(html).toContain('The transfer may fail');
    expect(html).not.toContain('An unpaid debt blocks this transfer');
  }
});
