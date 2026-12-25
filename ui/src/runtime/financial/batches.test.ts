import { expect, test } from 'bun:test';
import { buildRuntimeActivityEvents } from '@xln/core/node/api/public/activity-history';
import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const { useApp } = await import('../store');
useApp.setState({ tokenCatalog: [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }] });
const { walletMovements, wholeFrames } = await import('./movements');
const { batchMatches, chainBatches } = await import('./batches');
const { NO_FILTERS } = await import('./activity-filters');

const me = `0x${'11'.repeat(32)}`;
const hub = `0x${'22'.repeat(32)}`;
const tx = (byte: string) => `0x${byte.repeat(32)}`;
type Log = [string, Record<string, unknown>];
type Frame = { txs?: unknown[]; logs?: Log[] };
const seen = (eventType: string, byte: string): Log => ['JEventReceived', { eventType, txHash: tx(byte), blockNumber: 1200 }];
const eventsOf = (frames: Frame[]): RuntimeActivityEvent[] => frames.flatMap(({ txs = [], logs = [] }, index) => buildRuntimeActivityEvents({
  height: index + 1, timestamp: (index + 1) * 100,
  runtimeInput: { entityInputs: [{ entityId: me, entityTxs: txs as never }] },
  logs: logs.map(([message, data], id) => ({ id, timestamp: 0, level: 'info' as const, category: 'system' as const, message, data: { entityId: me, ...data } })),
}, { entityId: me })).reverse();
const batchesOf = (frames: Frame[]) => chainBatches(walletMovements(eventsOf(frames), me, [hub]), new Map([[hub, 'H1']]), 'Testnet');

test('every transaction that touched this Entity is a row, whatever was inside', () => {
  const rows = batchesOf([
    { logs: [seen('AccountSettled', 'a1'), seen('HankoBatchProcessed', 'a1')] },
    { logs: [seen('SecretRevealed', 'a2'), seen('HankoBatchProcessed', 'a2')] },
    { logs: [seen('HankoBatchProcessed', 'a3'), ['DisputeRecord', { counterpartyId: hub, stage: 'started', byUs: true, tokenId: 1, amount: 7_000_000n, txHash: tx('a3') }]] },
    { logs: [seen('AccountSettled', 'a4')] },
    { logs: [seen('AccountSettled', 'a5'), ['CollateralLocked', { counterpartyId: hub, requestId: 'r', tokenId: 1, amount: 9_000_000n, txHash: tx('a5') }]] },
    // A secret and a swap fill reach every Entity. They do not make a stranger's transaction one of this wallet.
    { logs: [seen('SecretRevealed', 'a6'), seen('HashLadderRevealRegistered', 'a6')] },
  ]);
  expect(rows.map(row => [row.title, row.txHash, row.batch.lines])).toEqual([
    ['On-chain transaction', tx('a5'), ['Balance secured, H1, 9.00 USDC']],
    ['On-chain transaction', tx('a4'), ['Money moved between an Account and a Reserve']],
    ['Your J-batch', tx('a3'), ['Dispute started, H1, 7.00 USDC']],
    ['Your J-batch', tx('a2'), ['Locked payment claimed with its secret']],
    ['Your J-batch', tx('a1'), ['Money moved between an Account and a Reserve']],
  ]);
  for (const row of rows) expect(row).toMatchObject({ state: 'done', tone: 'settled', technical: false, batch: { network: 'Testnet', block: 1200 } });
});

test('a batch names the signed moves that it carried, and one that was taken back stays in the history', () => {
  const move = { type: 'r2c', data: { counterpartyId: hub, tokenId: 1, amount: 8_000_000n } };
  const queued: Frame = { logs: [['JBatchQueued', {}]] };
  const [processed, back] = batchesOf([
    { txs: [move] }, queued,
    { txs: [{ type: 'j_abort_sent_batch', data: { reason: 'sign-again', requeueToCurrent: true } }] },
    queued, { logs: [seen('AccountSettled', 'b1'), seen('HankoBatchProcessed', 'b1')] },
  ]);
  expect(processed).toMatchObject({ title: 'Your J-batch', state: 'done', txHash: tx('b1'), batch: { lines: ['Moved to account, H1, 8.00 USDC'] } });
  expect(back).toMatchObject({ tone: 'failed', state: 'prepared again', txHash: null });
});

test('the filters look at what is inside a batch', () => {
  const [row] = batchesOf([{ logs: [seen('AccountSettled', 'c1'), ['CollateralLocked', { counterpartyId: hub, requestId: 'r', tokenId: 1, amount: 9_000_000n, txHash: tx('c1') }]] }]);
  const has = (filters: Partial<typeof NO_FILTERS>) => batchMatches(row!, { ...NO_FILTERS, ...filters });
  expect([{}, { kind: 'payments' }, { account: hub }, { token: '1' }, { q: 'h1' }, { q: 'C1C1' }, { state: 'done' as const }].map(has)).toEqual(Array(7).fill(true));
  expect([{ account: me }, { token: '2' }, { q: 'coffee' }, { state: 'failed' as const }].map(has)).toEqual(Array(4).fill(false));
});

test('a page that ends inside a frame gives the whole frame to the next page', () => {
  const at = (height: number, id: string) => ({ height, id }) as RuntimeActivityEvent;
  const events = [at(9, 'a'), at(8, 'b'), at(8, 'c')];
  expect(wholeFrames({ events, limit: 3, nextBeforeHeight: 7 })).toEqual({ events: [events[0]!], limit: 3, nextBeforeHeight: 8 });
  expect(wholeFrames({ events, limit: 4, nextBeforeHeight: 7 }).events).toBe(events);
  // One frame alone fills the page: it stays, and the history goes on below it.
  expect(wholeFrames({ events: events.slice(1), limit: 2, nextBeforeHeight: 7 }).nextBeforeHeight).toBe(7);
});
