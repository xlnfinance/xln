import { createAdapterReadCache } from '../read-cache';
import {
  advanceBatchWindow, attachBatchWindow, attachedBatchHistory, batchCoverage, earlierBatchCursor,
  historicalBatchCursor, readEarlierBatchWindow, type BatchWindow,
} from './movement-coverage';
import { batchMarks } from './movement-batch';
import { expect, test } from 'bun:test';
import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import { buildRuntimeActivityEvents } from '@xln/core/node/api/public/activity-history';
import { withDirectTransfers, type DirectTransfer } from './direct-transfers';
import { walletMovements } from './movement-projection';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { asTokenId } from '@xln/core/protocol/units';
import { movementsCsv } from './movements-csv';
import { tokenCatalogMeta } from './swap-assets/metadata';

const swap = (type: 'swap' | 'cross_swap'): RuntimeActivityEvent => ({
  id: 'order-event', height: 7, timestamp: 1000, kind: 'offchain', type,
  source: 'runtime_input', direction: 'out', title: 'Swap placed', subtitle: '',
  status: 'placed', entityId: 'self', counterpartyId: 'remote-entity',
  tokenId: 1, amount: '1000000', quoteTokenId: 2, quoteAmount: '2000000',
  orderId: 'order-7', rawType: 'placeSwapOffer',
});

test('swap history retains both quoted assets and the order identity', () => {
  const result = walletMovements([swap('swap')], 'self', ['remote-entity']);
  expect(result).toHaveLength(1);
  expect(result[0]!.amount).toBe(1000000n);
  expect(result[0]!.quoteAmount).toBe(2000000n);
  expect(result[0]!.quoteTokenId).toBe(2);
  expect(result[0]!.detail).toBe('Order order-7');
  expect(result[0]!.state).toBe('placed'); // A past placement is not evidence the order remains open.
});

test('the CSV export runs no formula from a foreign note and gives numbers that a spreadsheet can add', () => {
  const catalog = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USD Coin', decimals: asTokenDecimals(6) }];
  const row = walletMovements([swap('swap')], 'self', ['remote-entity'])[0]!;
  const [head, first, second, third] = movementsCsv([
    { ...row, amount: 1_234_567_500_000n, note: '=HYPERLINK("https://evil.example","refund")', fee: { tokenId: 1, amount: 1n } },
    { ...row, amount: -5_000_000n, note: ' @SUM(A1)' },
    { ...row, note: 'rent, "May"' },
  ], tokenId => tokenCatalogMeta(catalog, tokenId)).split('\n');
  expect(head).toContain('date,title,direction,amount,token,');
  expect(first).toContain(`"'=HYPERLINK(""https://evil.example"",""refund"")"`);
  expect(first).toContain(',1234567.5,"USDC",');
  expect(first).toContain(',0.000001,"USDC",');
  expect(second).toContain(`"' @SUM(A1)"`);
  expect(second).toContain(',-5,"USDC",');
  expect(third).toContain('"rent, ""May"""');
  // One id can name two tokens: each side of a swap between networks takes the name from its own network.
  const swapped = movementsCsv([{ ...row, tokenId: 1, network: 'here', quoteTokenId: 1, quoteNetwork: 'there', quoteAmount: 1n }],
    (tokenId, network) => ({ ...tokenCatalogMeta(catalog, tokenId), symbol: `coin-${network}` }));
  for (const symbol of ['"coin-here"', '"coin-there"']) expect(swapped).toContain(symbol);
});

test('cross-jurisdiction history retains the remote recipient without a bilateral account', () => {
  expect(walletMovements([swap('cross_swap')], 'self', ['hub'])).toHaveLength(1);
  expect(walletMovements([swap('cross_swap')], 'other', ['hub'])).toHaveLength(0);
});

test('equal direct payments remain separate across counterparties and nearby frames', () => {
  const payment = (id: string, counterpartyId: string, height: number): RuntimeActivityEvent => ({
    ...swap('swap'), id, counterpartyId, height, type: 'payment', rawType: 'direct_payment', status: 'committed',
  });
  const records = [payment('first', 'alice', 7), payment('second', 'alice', 8), payment('third', 'bob', 8)];
  expect(walletMovements(records, 'self', ['alice', 'bob'])).toHaveLength(3);
});

test('on-chain observations remain visible without a bilateral account', () => {
  const event: RuntimeActivityEvent = { ...swap('swap'), kind: 'onchain', type: 'j_event', source: 'j_input', rawType: 'ReserveUpdated', title: 'Reserve updated' };
  const rows = walletMovements([event], 'self', []);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.kind).toBe('onchain');
});

test('repeated settings do not claim an unproven bilateral update', () => {
  const event: RuntimeActivityEvent = { ...swap('swap'), type: 'account', rawType: 'set_credit_limit' };
  const rows = walletMovements([event, { ...event, id: 'next', height: 8 }], 'self', ['remote-entity']);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.detail !== 'both ways')).toBe(true);
});

test('equal HTLC sends keep separate identities and only their observed accounts', () => {
  const payment = (hash: string): RuntimeActivityEvent => ({ ...swap('swap'), id: hash, hash, type: 'htlc', rawType: 'HtlcFinalized', source: 'runtime_log', status: 'finalized', counterpartyId: 'hub' });
  const rows = walletMovements([payment('hash-alice'), payment('hash-bob')], 'self', ['hub']);
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.counterpartyId)).toEqual(['hub', 'hub']);
  expect(rows.every(row => row.viaId === null)).toBe(true);
});

test('chain liveness and account resend markers are not money movements', () => {
  const events: RuntimeActivityEvent[] = [
    { ...swap('swap'), type: 'j_event', kind: 'onchain', source: 'j_input', rawType: 'liveness' },
    { ...swap('swap'), type: 'account', rawType: 'proposeAccountsNow' },
  ];
  expect(walletMovements(events, 'self', [])).toEqual([]);
});

const htlcEvent = (event: Partial<RuntimeActivityEvent>): RuntimeActivityEvent => ({
  id: 'receipt', height: 12, timestamp: 1200, kind: 'offchain', type: 'payment',
  source: 'runtime_log', direction: 'in', rawType: 'HtlcReceived', status: 'received',
  title: 'Payment received', subtitle: '', entityId: 'self', counterpartyId: 'hub',
  hash: 'same-hashlock', amount: '10', tokenId: 1, ...event,
});

test('a committed receive log settles only its recipient when both entities share a runtime', () => {
  const payer = `0x${'11'.repeat(32)}`;
  const payee = `0x${'22'.repeat(32)}`;
  const journal = {
    height: 7, timestamp: 700, logs: [{
      id: 1, timestamp: 700, level: 'info' as const, category: 'account' as const, message: 'HtlcReceived', entityId: payee,
      data: { fromEntity: payer, toEntity: payee, hashlock: 'same-hashlock', tokenId: 1, amount: '10' },
    }],
  };
  const view = (self: string, peer: string) =>
    walletMovements(buildRuntimeActivityEvents(journal, { entityId: self }), self, [peer])[0];
  expect(view(payee, payer)).toMatchObject({ direction: 'in', tone: 'settled', height: 7, timestamp: 700 });
  expect(view(payer, payee)).toMatchObject({ direction: 'out', tone: 'inflight' });
});

test('incoming payment settles at its own committed receipt, even with a later account record', () => {
  const lock = htlcEvent({ source: 'runtime_input', rawType: 'htlc_lock', status: 'locked', height: 15, timestamp: 1500 });
  const receipt = htlcEvent({});
  const rows = walletMovements([lock, receipt], 'SELF', ['hub']);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ direction: 'in', state: 'settled', tone: 'settled', height: 12, timestamp: 1200 });
  for (const patch of [
    { source: 'runtime_input' }, { direction: 'out' }, { entityId: 'other' }, { entityId: undefined },
    { rawType: 'HtlcFinalized', status: 'finalized' }, { rawType: 'HtlcInitiated', status: 'started' },
  ] as const) {
    expect(walletMovements([lock, { ...receipt, ...patch }], 'self', ['hub'])[0]?.tone).toBe('inflight');
  }
});

test('an inbound receipt cannot settle a forwarded payment or the sending leg of a self-cycle', () => {
  const receive = htlcEvent({});
  const incomingLock = htlcEvent({ source: 'runtime_input', rawType: 'htlc_lock', status: 'locked', height: 9 });
  const outboundLock = { ...incomingLock, direction: 'out' as const, counterpartyId: 'next', height: 8 };
  expect(walletMovements([incomingLock, outboundLock, receive], 'self', ['hub', 'next'])[0]?.tone).toBe('inflight');
  const cycle = htlcEvent({ rawType: 'HtlcInitiated', status: 'started', direction: 'neutral', counterpartyId: 'self', height: 3 });
  expect(walletMovements([incomingLock, cycle, receive], 'self', ['hub'])[0]).toMatchObject({ direction: 'out', tone: 'inflight' });
  const finalized = htlcEvent({ rawType: 'HtlcFinalized', status: 'finalized', direction: 'out', height: 11, timestamp: 1100 });
  expect(walletMovements([incomingLock, cycle, receive, finalized], 'self', ['hub'])[0]).toMatchObject({
    direction: 'out', tone: 'settled', height: 11, timestamp: 1100,
  });
});

test('failure supplies the state, the reason and the evidence frame even in the presence of a terminal receipt', () => {
  const failed = htlcEvent({ rawType: 'HtlcFailed', status: 'failed', subtitle: 'deadline', height: 8, timestamp: 800 });
  const row = (reason?: string) => walletMovements([htlcEvent({}), { ...failed, reason }], 'self', ['hub'])[0];
  expect(row('next_hop_offline')).toMatchObject({
    tone: 'failed', state: 'failed', height: 8, timestamp: 800,
    detail: 'The recipient is offline or cannot be reached. The money stays with you. Async and Trusted delivery also work while the recipient is offline.',
  });
  expect(row('insufficient_capacity')?.detail).toBe(
    'A hub on the way cannot carry this amount now. The money stays with you. Try a smaller amount or another route.');
  // Only the hub's word is evidence: without a known one the text does not blame the recipient.
  for (const unknown of [undefined, 'downstream_error', 'constructor']) {
    expect(row(unknown)?.detail).toBe('It did not reach the recipient. The money stays with you.');
  }
});

test('a withdrawal is one money row that follows its batch to the chain transaction', () => {
  const address = `0x${'ab'.repeat(20)}`;
  const withdraw: RuntimeActivityEvent = {
    ...swap('swap'), id: 'withdraw', kind: 'onchain', type: 'j_batch', title: 'Withdrew', status: 'queued', rawType: 'r2e',
    counterpartyId: `0x${'0'.repeat(24)}${address.slice(2)}`, orderId: undefined, quoteTokenId: undefined, quoteAmount: undefined,
  };
  const sent: RuntimeActivityEvent = { ...withdraw, id: 'sent', height: 8, source: 'runtime_log', rawType: 'JBatchQueued', status: 'updated' };
  const processed: RuntimeActivityEvent = { ...sent, id: 'processed', height: 9, source: 'j_input', type: 'j_event', rawType: 'HankoBatchProcessed', txHash: '0xfeed' };
  const money = (events: RuntimeActivityEvent[]) => walletMovements(events, 'self', []).filter(row => !row.technical);
  expect(money([withdraw]).map(row => row.state)).toEqual(['not sent yet']);
  expect(money([sent, withdraw]).map(row => row.state)).toEqual(['confirming']);
  expect(money([processed, sent, withdraw])).toMatchObject([{ title: 'Withdrew', address, counterpartyId: null, txHash: '0xfeed', tone: 'settled' }]);
  // A search or an older page holds the move alone: its fate comes from the batch records, and without them nobody says "not sent yet".
  const alone = (fates: { events: RuntimeActivityEvent[]; fromHeight: number; newest: boolean }) => walletMovements([withdraw], 'self', [], { marks: fates.events, fromHeight: fates.fromHeight, toHeight: 100, newest: fates.newest }).map(row => row.state);
  expect(alone({ events: [processed, sent], fromHeight: 1, newest: true })).toEqual(['done']);
  expect(alone({ events: [processed, sent], fromHeight: 0, newest: true })).toEqual(['state not known here']);
  // Records that stop below the newest frame can prove the end of a move, never that it has none.
  expect(alone({ events: [processed, sent], fromHeight: 1, newest: false })).toEqual(['done']);
  expect(alone({ events: [sent], fromHeight: 1, newest: false })).toEqual(['state not known here']);
  expect(alone({ events: [], fromHeight: withdraw.height + 1, newest: true })).toEqual(['state not known here']);
  // A fee bump and the end of a batch sent before this one prove nothing about it.
  const earlier = { ...sent, id: 'earlier', height: 5 };
  expect(money([processed, sent, withdraw, earlier]).map(row => row.state)).toEqual(['not sent yet']);
});

test('a move out of an account that the Runtime ended says where the money is', () => {
  const move = (id: string, height: number): RuntimeActivityEvent => ({
    ...swap('swap'), id, height, type: 'settlement', title: 'Settlement propose', status: 'settle_propose', rawType: 'settle_propose',
    direction: 'neutral', counterpartyId: 'hub', orderId: undefined, quoteTokenId: undefined, quoteAmount: undefined,
  });
  const refused = (height: number, status: string): RuntimeActivityEvent => ({
    ...move(`refused-${height}`, height), source: 'runtime_log', title: 'SettlementRefused', rawType: 'SettlementRefused', status, amount: undefined,
  });
  const money = (events: RuntimeActivityEvent[]) => walletMovements(events, 'self', ['hub']).filter(row => !row.technical)
    .map(row => [row.id, row.tone, row.state]);
  // The second command met the settlement of the first one, which goes on.
  expect(money([refused(9, 'workspace_exists'), move('second', 9), move('first', 7)])).toEqual([
    ['second', 'failed', 'not moved'], ['first', 'pending', 'not sent yet'],
  ]);
  expect(money([refused(9, 'workspace_changed'), move('first', 7)])).toEqual([['first', 'failed', 'not moved']]);
  expect(money([refused(9, 'already_submitted'), move('first', 7)])).toEqual([['first', 'failed', 'stopped in reserve']]);
  // The open settlement can wait in the person's own batch, and then only the person ends the wait.
  const [second] = walletMovements([refused(9, 'workspace_exists'), move('second', 9)], 'self', ['hub']);
  expect(second?.detail).toContain('sign it there');
});

test('a settlement that ended with one hub leaves the withdrawal from another hub alone', () => {
  const user = `0x${'11'.repeat(32)}`;
  const hub = `0x${'22'.repeat(32)}`;
  const otherHub = `0x${'33'.repeat(32)}`;
  const withdrawal = { type: 'settle_propose', data: {
    counterpartyEntityId: hub, ops: [{ type: 'c2r', tokenId: 1, amount: 5n }],
    continuation: { actions: [{ type: 'r2e', receivingEntity: `0x${'00'.repeat(12)}${'ab'.repeat(20)}` }] },
  } };
  const rows = (height: number, entityTxs: unknown[], logs: unknown[]) => buildRuntimeActivityEvents({
    height, timestamp: height * 100, logs, runtimeInput: { runtimeTxs: [], entityInputs: [{ entityId: user, entityTxs }] },
  } as unknown as Parameters<typeof buildRuntimeActivityEvents>[0], { entityId: user });
  const stateAfterEndAt = (counterpartyId: string) => walletMovements([
    ...rows(9, [], [{ id: 1, timestamp: 900, level: 'info', category: 'system', message: 'SettlementRefused',
      data: { entityId: user, counterpartyId, reason: 'workspace_missing' } }]),
    ...rows(7, [withdrawal], []),
  ], user, [hub, otherHub]).map(row => row.state);
  expect(stateAfterEndAt(otherHub)).toEqual(['not sent yet']);
  expect(stateAfterEndAt(hub)).toEqual(['not moved']);
});

test('a returned deposit fee is a money row that says what happened', () => {
  const user = `0x${'11'.repeat(32)}`;
  const hub = `0x${'22'.repeat(32)}`;
  const accountTxs = [{ type: 'rebalance_refund', data: { requestId: 'request', requestTokenId: 1, amount: 5n, reason: 'timeout' } }];
  const journal = { height: 7, timestamp: 700, logs: [{ id: 1, timestamp: 700, level: 'info' as const, category: 'system' as const,
    message: 'AccountFrameReceived', data: { entityId: user, counterpartyId: hub, accountFrameHash: '0xf1', accountTxs } }] };
  const [row] = walletMovements(buildRuntimeActivityEvents(journal, { entityId: user }), user, [hub]);
  expect(row).toMatchObject({ title: 'Deposit fee returned', direction: 'in', amount: 5n, tokenId: 1, technical: false, state: 'returned' });
  expect(row?.detail).toContain('gave the fee back');
});

test('protocol records are technical; money keeps its fee and note', () => {
  const sent: RuntimeActivityEvent = {
    ...swap('swap'), id: 'pay', hash: 'h', type: 'htlc', rawType: 'HtlcInitiated', source: 'runtime_log', status: 'initiated',
    counterpartyId: 'remote-entity', feeTokenId: 1, feeAmount: '40', note: 'Coffee',
  };
  const secret: RuntimeActivityEvent = { ...swap('swap'), id: 'secret', kind: 'onchain', type: 'j_event', source: 'j_input', rawType: 'SecretRevealed', title: 'Secret revealed' };
  const opened: RuntimeActivityEvent = { ...swap('swap'), id: 'open', type: 'account', rawType: 'openAccount', title: 'Open account' };
  const limit: RuntimeActivityEvent = { ...opened, id: 'limit', rawType: 'set_credit_limit', title: 'Credit limit' };
  const rows = walletMovements([sent, secret, opened, limit, swap('swap')], 'self', ['remote-entity']);
  expect(rows.filter(row => !row.technical).map(row => row.title).sort()).toEqual(['Account opened', 'Sent']);
  expect(rows.find(row => row.title === 'Sent')).toMatchObject({ fee: { tokenId: 1, amount: 40n }, note: 'Coffee' });
});

test('a hub reads which payment a dispute left in doubt, and what to check', () => {
  const frame = `0x${'ef'.repeat(32)}`;
  expect(rowsOf(me, [{ logs: [['PaymentInDoubt',
    { entityId: me, counterpartyId: hubId, tokenId: 1, amount: 500n, accountFrameHash: frame }]] }])).toMatchObject([{
    title: 'Payment in doubt', direction: 'out', counterpartyId: hubId, tokenId: 1, amount: 500n, state: 'in doubt', technical: false,
    detail: expect.stringMatching(new RegExp(`check the final proof.*${frame}`)),
  }]);
});

test('a loan is a row for the payout and one for each repayment, in the amounts that moved', () => {
  const settled = (txType: string, amount: bigint) => ({ txs: [], logs: [['LendingSettled',
    { entityId: me, counterpartyId: hubId, txType, orderId: 'loan', tokenId: 1, amount }] as [string, Record<string, unknown>]] });
  const rows = rowsOf(me, [settled('lending_disburse', 100n), settled('lending_repay', 40n), settled('lending_repay', 61n)]);
  expect(rows.map(row => [row.title, row.direction, row.amount])).toEqual([['Repaid', 'out', 61n], ['Repaid', 'out', 40n], ['Borrowed', 'in', 100n]]);
});

test('a direct transfer is a row with its transaction, on the one page that covers its height', () => {
  const transfer: DirectTransfer = {
    txHash: `0x${'ab'.repeat(32)}`, rawTransaction: '0x01', nonce: 0,
    entityId: 'self', signerId: 'own-address', address: `0x${'cd'.repeat(20)}`,
    tokenId: 1, amount: 10n, height: 7, timestamp: 2000, state: 'sent',
  };
  const history = walletMovements([swap('swap')], 'self', ['remote-entity']);
  const [row, older] = withDirectTransfers(history, [transfer], {}, 6);
  expect(row).toMatchObject({
    title: 'Sent from your address', direction: 'out', amount: 10n, txHash: transfer.txHash,
    address: transfer.address, tone: 'inflight', state: 'confirming',
  });
  expect(older).toBe(history[0]!);
  expect(withDirectTransfers(history, [{ ...transfer, state: 'confirmed' }], { q: 'ABABAB' }, 6)[0]).toMatchObject({ tone: 'settled', state: 'done' });
  expect(withDirectTransfers(history, [transfer], {}, 7)).toBe(history);
  expect(withDirectTransfers(history, [transfer], { beforeHeight: 6 }, null)).toBe(history);
  expect(withDirectTransfers(history, [transfer], { toTimestamp: 1999 }, null)).toBe(history);
  expect(withDirectTransfers(history, [transfer], { q: 'another address' }, null)).toBe(history);
});

const me = `0x${'11'.repeat(32)}`;
const hubId = `0x${'22'.repeat(32)}`;
const bob = `0x${'33'.repeat(32)}`;
/** The record of a frame that the hub proposed and `me` committed. */
const committed = (accountFrameHash: string, accountTx: unknown): [string, Record<string, unknown>] =>
  ['AccountFrameReceived', { entityId: me, counterpartyId: hubId, accountFrameHash, accountTxs: [accountTx] }];
/** The wallet's rows for one Entity from frames as the journal keeps them, newest first. */
const rowsOf = (self: string, frames: Array<{ txs?: unknown[]; logs?: Array<[string, Record<string, unknown>]> }>) =>
  walletMovements(
    frames.flatMap(({ txs = [], logs = [] }, index) => buildRuntimeActivityEvents({
      height: index + 1,
      timestamp: (index + 1) * 100,
      runtimeInput: { entityInputs: [{ entityId: me, entityTxs: txs as never }] },
      logs: logs.map(([message, data], id) => ({
        id, timestamp: 0, level: 'info' as const, category: 'system' as const, message, data,
      })),
    }, { entityId: self })).reverse(),
    self,
    [hubId],
  );

test('a direct payment ends in its own row: the own leg is signed, or the engine refused it', () => {
  const pay = (targetEntityId: string) => ({
    type: 'directPayment', data: { targetEntityId, tokenId: 1, amount: 7n, senderAmount: 9n, route: [me, hubId, targetEntityId], deliveryMode: 'trusted' },
  });
  const sent = { entityId: me, counterpartyId: hubId, targetEntityId: bob, tokenId: 1, amount: 7n, feeAmount: 2n, deliveryMode: 'trusted' };
  const failed = { entityId: me, targetEntityId: bob, tokenId: 1, amount: 7n, reason: 'insufficient_capacity' };
  expect(rowsOf(me, [{ txs: [pay(bob)] }])).toMatchObject([{ counterpartyId: bob, viaId: hubId, tone: 'inflight' }]);
  const rows = rowsOf(me, [
    { txs: [pay(bob)] }, { txs: [pay(bob)] }, { logs: [['PaymentSent', sent]] }, { logs: [['PaymentFailed', failed]] },
  ]);
  expect(rows.map(row => [row.tone, row.height])).toEqual([['failed', 4], ['settled', 3]]);
  // The hub keeps its fee of a Trusted payment, and the payer sees it beside the amount.
  expect(rows.map(row => [row.amount, row.fee])).toEqual([[7n, null], [7n, { tokenId: 1, amount: 2n }]]);
  expect(rows[0]!.detail).toBe('You do not have that much free in this account. Your money stays where it was.');
  expect(rowsOf(me, [{ txs: [pay(bob)] }, { logs: [['PaymentFailed', { ...failed, reason: 'account_in_dispute' }]] }])[0]!.detail)
    .toBe('The account is closed for a dispute. Your money stays where it was. Pay through another account.');
  // The payee on the same device has its own record of the money.
  expect(rowsOf(bob, [{ txs: [pay(bob)] }, { logs: [['PaymentSent', sent]] }])).toEqual([]);
});

test('money that somebody sent over the chain is a row with its amount and its transaction, and an own batch stays one row', () => {
  const [gift, funded, own] = ['aa', 'bb', 'cc'].map(byte => `0x${byte.repeat(32)}`);
  const seen = (eventType: string, txHash: string | undefined) => ['JEventReceived', { entityId: me, eventType, txHash }] as [string, Record<string, unknown>];
  const received = (txHash: string | undefined) =>
    ({ logs: [['AccountReceived', { entityId: me, counterpartyId: hubId, tokenId: 1, amount: 8n, txHash }]] }) as Parameters<typeof rowsOf>[1][number];
  const came = [
    { logs: [seen('ReserveUpdated', gift), ['ReserveReceived', { entityId: me, tokenId: 1, amount: 9n, txHash: gift }]] },
    { logs: [seen('AccountSettled', funded)] },
    received(funded),
  ] as Parameters<typeof rowsOf>[1];
  const money = { direction: 'in', kind: 'onchain', tone: 'settled', state: 'done', fee: null };
  const shown = (frames: Parameters<typeof rowsOf>[1]) => rowsOf(me, frames).filter(row => !row.technical);
  expect(shown(came)).toMatchObject([
    { ...money, title: 'Added to account', amount: 8n, txHash: funded, counterpartyId: hubId },
    { ...money, title: 'Received in reserve', amount: 9n, txHash: gift, counterpartyId: null },
  ]);
  expect(rowsOf(bob, came)).toEqual([]);
  expect(shown([
    { txs: [{ type: 'r2c', data: { counterpartyId: hubId, tokenId: 1, amount: 8n } }] },
    { logs: [['JBatchQueued', { entityId: me }]] },
    { logs: [seen('AccountSettled', own), seen('HankoBatchProcessed', own)] },
    received(own),
  ])).toMatchObject([{ title: 'Moved to account', state: 'done', txHash: own }]);
  // The end of a page, a day or a search can cut the own batch off. The row stays, and its title is true of both.
  expect(shown([received(own)])).toMatchObject([{ ...money, title: 'Added to account', amount: 8n, txHash: own }]);
});

test('a dispute is a row for its start, its answer and its payout, with the amount and the time', () => {
  const record = (stage: string, more: Record<string, unknown>): Parameters<typeof rowsOf>[1][number] =>
    ({ logs: [['DisputeRecord', { entityId: me, counterpartyId: hubId, stage, byUs: true, txHash: `0x${'dd'.repeat(32)}`, ...more }]] });
  const usdc = (amount: bigint) => ({ tokenId: 1, amount });
  const rows = rowsOf(me, [
    record('started', usdc(700n)), record('answered', { byUs: false, ...usdc(-5n) }), record('finished', usdc(690n)), record('finished', usdc(-5n)), record('finished', {}),
  ]);
  expect(rows.map(row => [row.title, row.direction, row.amount, row.state, row.timestamp])).toEqual([
    ['Dispute finished', 'neutral', null, 'done', 500],
    ['Paid in a dispute', 'out', 5n, 'done', 400],
    ['Paid out by a dispute', 'in', 690n, 'done', 300],
    ['The other side answered the dispute', 'neutral', 5n, 'you owe', 200],
    ['Dispute started', 'neutral', 700n, 'your claim', 100],
  ]);
  for (const row of rows) expect(row).toMatchObject({ kind: 'onchain', counterpartyId: hubId, technical: false, txHash: `0x${'dd'.repeat(32)}` });
  expect(rowsOf(bob, [record('started', usdc(700n))])).toEqual([]);
});

test('collateral that a person asked for is one row with its fee, from the request to the transaction', () => {
  const asked = { entityId: me, counterpartyId: hubId, requestId: 'rebalance:left:1:4', tokenId: 1, amount: 700n, feeAmount: 3n };
  const { feeAmount: _, ...locked } = { ...asked, txHash: `0x${'dd'.repeat(32)}` };
  const row = { kind: 'onchain', direction: 'neutral', counterpartyId: hubId, amount: 700n, fee: { tokenId: 1, amount: 3n }, technical: false };
  const request = { logs: [['CollateralRequested', asked]] } as Parameters<typeof rowsOf>[1][number];
  expect(rowsOf(me, [request])).toMatchObject([{ ...row, title: 'Securing your balance', tone: 'inflight', txHash: null }]);
  const rows = rowsOf(me, [request, { logs: [['CollateralLocked', locked]] }]);
  expect(rows).toMatchObject([{ ...row, title: 'Balance secured', tone: 'settled', state: 'done', txHash: locked.txHash }]);
  expect(rows[0]!.detail).not.toContain('rebalance:');
  expect(rowsOf(bob, [request])).toEqual([]);
  const refund = { type: 'rebalance_refund', data: { requestId: asked.requestId, requestTokenId: 1, amount: 3n, reason: 'timeout' } };
  expect(rowsOf(me, [request, { logs: [committed('0xf2', refund)] }])).toMatchObject([{ title: 'Deposit fee returned', direction: 'in', amount: 3n, state: 'returned' }]);
});

test('money that leaves an account for another person is sent, and money that only changes its place is moved', () => {
  const leave = (next: unknown[]) => rowsOf(me, [{ txs: [{ type: 'settle_propose', data: {
    counterpartyEntityId: hubId, ops: [{ type: 'c2r', tokenId: 1, amount: 6n }], continuation: { actions: next, broadcast: true },
  } }] }]);
  const sent = { title: 'Sent from account', direction: 'out', counterpartyId: bob, amount: 6n, technical: false };
  expect(leave([{ type: 'r2r', toEntityId: bob, tokenId: 1, amount: 6n }])).toMatchObject([sent]);
  expect(leave([{ type: 'r2c', counterpartyId: hubId, receivingEntityId: bob, tokenId: 1, amount: 6n }])).toMatchObject([sent]);
  const moved = { title: 'Moved out of account', direction: 'neutral', counterpartyId: hubId, amount: 6n };
  expect(leave([])).toMatchObject([moved]);
  expect(leave([{ type: 'r2c', counterpartyId: hubId, tokenId: 1, amount: 6n }])).toMatchObject([moved]);
});

test('a refused order and an order closed by the hub are rows with their reason', () => {
  const refused = { entityId: me, txType: 'swap_offer', reason: 'Too many open same-j swap offers: max 32', offerId: 'o1', giveTokenId: 1, giveAmount: 5n };
  expect(rowsOf(me, [{ logs: [['CommandRefused', refused]] }])).toMatchObject([{
    title: 'Order was not placed', tone: 'failed', state: 'refused', technical: false, amount: 5n,
    detail: 'This account already holds as many open orders as it can. Cancel one of them and try again. Order o1',
  }]);
  // A code that no sentence explains stays readable here, because the notice points to this row.
  expect(rowsOf(me, [{ logs: [['CommandRefused', { ...refused, reason: 'SOME_NEW_CODE:1' }]] }])[0]!.detail)
    .toBe('Your money stays where it was. Reason: SOME_NEW_CODE:1 Order o1');
  const closed: RuntimeActivityEvent = { ...swap('swap'), quoteAmount: undefined, status: 'closed', reason: 'book-full:10', rawType: 'swap_resolve' };
  expect(walletMovements([closed], 'self', ['remote-entity'])).toMatchObject([{
    title: 'Order closed by the hub', tone: 'failed', technical: false, detail: 'The order book of this hub is full. Try again later. Order order-7',
  }]);
  expect(walletMovements([{ ...closed, reason: 'cancel_request' }], 'self', ['remote-entity'])).toMatchObject([{
    title: 'Order cancelled', tone: 'neutral', technical: false,
  }]);
});

test('a swap of one account is no row of another account on the same device', () => {
  const fill = { type: 'swap_resolve', data: {
    offerId: 'o1', giveTokenId: 1, wantTokenId: 2, expectedRestingGiveAmount: 150n, giveAmount: 150n, wantAmount: 59n, feeAmount: 0n, cancelRemainder: true,
  } };
  const frames = [{ logs: [committed('0xf9', fill)] }];
  expect(rowsOf(me, frames)).toMatchObject([{ title: 'Swapped', tone: 'settled', amount: 150n, quoteAmount: 59n }]);
  expect(rowsOf(bob, frames)).toEqual([]);
});

test('an order that closes without a trade is named by the order and by what is free again', () => {
  const place = { txs: [{ type: 'placeSwapOffer', data: {
    counterpartyEntityId: hubId, offerId: 'o7', giveTokenId: 1, giveAmount: 60n, wantTokenId: 2, wantAmount: 25n,
  } }] };
  const close = (expectedRestingGiveAmount: bigint, comment = 'cancel_request') => ({ logs: [committed('0xf7', { type: 'swap_resolve', data: {
    offerId: 'o7', giveTokenId: 1, wantTokenId: 2, expectedRestingGiveAmount, giveAmount: 0n, wantAmount: 0n, feeAmount: 0n, cancelRemainder: true, comment,
  } })] });
  const shown = (...frames: Parameters<typeof rowsOf>[1]) => rowsOf(me, frames).filter(row => !row.technical);
  expect(shown(place, close(60n))).toMatchObject([
    { title: 'Order cancelled, nothing traded', state: 'closed', tokenId: 1, amount: 60n, quoteTokenId: 2, quoteAmount: 25n },
  ]);
  expect(shown(place, close(60n, 'book-full:10'))).toMatchObject([{ title: 'Order closed by the hub, nothing traded', amount: 60n, quoteAmount: 25n }]);
  // 20 of the 60 were traded before, or the order is not on this page: the row names only the sum that is free again.
  expect(shown(place, close(40n))).toMatchObject([{ title: 'Order cancelled', amount: 40n, quoteAmount: null }]);
  expect(shown(close(60n))).toMatchObject([{ title: 'Order cancelled', amount: 60n, quoteAmount: null }]);
});

test('an order across networks is a swap only after its close, with the amounts that moved', () => {
  const route = {
    orderId: 'x1', status: 'intent',
    source: { jurisdiction: 'stack:1', entityId: me, counterpartyEntityId: hubId, tokenId: 1, amount: 100n },
    target: { jurisdiction: 'stack:2', entityId: hubId, counterpartyEntityId: bob, tokenId: 2, amount: 50n },
  };
  const signed = { txs: [{ type: 'prepareCrossJurisdictionSwap', data: { route } }] };
  // The same token id names two tokens here, so each leg says which network lists it.
  const networks = { network: 'stack:1', quoteNetwork: 'stack:2' };
  expect(rowsOf(me, [signed])).toMatchObject([{ title: 'Order across Jurisdictions signed', state: 'signed', ...networks }]);
  const close = {
    counterpartyId: hubId, orderId: 'x1', sourceEntityId: me, sourceJurisdiction: 'stack:1', sourceTokenId: 1, sourceAmount: 40n,
    targetEntityId: bob, targetJurisdiction: 'stack:2', targetTokenId: 2, targetAmount: 20n,
  };
  expect(rowsOf(me, [signed, { logs: [['CrossSwapClosed', { ...close, entityId: me, leg: 'source' }]] }])).toMatchObject([{
    title: 'Swapped across Jurisdictions', tone: 'settled', amount: 40n, quoteAmount: 20n, ...networks,
  }]);
  expect(rowsOf(bob, [signed, { logs: [['CrossSwapClosed', { ...close, entityId: bob, leg: 'target' }]] }])).toMatchObject([{
    title: 'Swapped across Jurisdictions', tone: 'settled', tokenId: 2, amount: 20n, quoteAmount: null, network: 'stack:2',
  }]);
  const nothing = { ...close, entityId: me, leg: 'source', sourceAmount: 0n, targetAmount: 0n };
  expect(rowsOf(me, [signed, { logs: [['CrossSwapClosed', nothing]] }])).toMatchObject([{
    title: 'Order across Jurisdictions closed, nothing traded', tone: 'neutral', state: 'closed', amount: 100n, quoteAmount: 50n, ...networks,
  }]);
  // Money that left without anything in return is no order that closed without a trade.
  expect(rowsOf(me, [signed, { logs: [['CrossSwapClosed', { ...nothing, sourceAmount: 40n }]] }])).toMatchObject([{ amount: 40n, quoteAmount: 0n }]);
});

test('filtered or older activity pages resolve withdrawal fate from external batch marks (ui-2-001)', async () => {
  const { buildMarksQuery, safeMarksSlice } = await import('./movements');
  const { UNKNOWN_MOVE_STATE, mergeBatchMarks, needsEarlierBatchMark } = await import('./movement-batch');
  const r2e: RuntimeActivityEvent = {
    ...swap('swap'), id: 'r2e-7', height: 7, kind: 'onchain', type: 'j_batch',
    rawType: 'r2e', status: 'queued', title: 'Withdrew', entityId: 'self', amount: '5000000',
  };
  const queued: RuntimeActivityEvent = {
    ...r2e, id: 'q-8', height: 8, rawType: 'JBatchQueued', status: 'sent', title: 'Batch queued',
  };
  const processed: RuntimeActivityEvent = {
    ...r2e, id: 'p-9', height: 9, rawType: 'HankoBatchProcessed', status: 'confirmed', title: 'Batch mined', txHash: '0xabc',
  };
  // Head-anchored query has NO beforeHeight so older pages continue tracking newly mined batches.
  expect(buildMarksQuery('self')).toEqual({
    entityId: 'self',
    types: ['j_event', 'j_batch', 'settlement'],
    limit: 500,
    scanLimit: 1000,
  });
  // Full marks page trims the potentially truncated bottom frame and shifts fromHeight above it.
  expect(safeMarksSlice({
    events: [{ ...processed, height: 12 }, { ...queued, height: 10 }, { ...r2e, height: 10 }],
    limit: 3,
    fromHeight: 10,
    toHeight: 12,
    nextBeforeHeight: 9,
  })).toEqual({
    events: [{ ...processed, height: 12 }],
    fromHeight: 11,
    toHeight: 12,
    nextBeforeHeight: 10,
    valid: true,
  });
  const range = { events: [], limit: 500, fromHeight: 1, toHeight: 100, nextBeforeHeight: null };
  expect(safeMarksSlice({ ...range, scannedFrames: 0 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, fromHeight: 0 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, fromHeight: 101 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, events: [{ ...r2e, height: 100 }], limit: 1 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, availability: 'complete', unavailableThroughHeight: 0 }).valid).toBe(true);
  expect(safeMarksSlice({ ...range, availability: 'partial', unavailableThroughHeight: 100 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, availability: 'partial', unavailableThroughHeight: 0 }).valid).toBe(false);
  expect(safeMarksSlice({ ...range, availability: 'complete', unavailableThroughHeight: 0, nextBeforeHeight: 10 }).valid).toBe(false);
  expect(needsEarlierBatchMark([queued, processed], 6, 7)).toBe(true);
  expect(needsEarlierBatchMark([], 1, 7)).toBe(false);
  expect(needsEarlierBatchMark([{ ...queued, height: 5, rawType: 'SettlementRefused' }], 5, 7)).toBe(true);
  // While external marks are loading or errored (null), show neutral unknown state (never pending "not sent yet").
  const pendingMarks = walletMovements([r2e], 'self', [], null);
  expect(pendingMarks[0]).toMatchObject({ tone: 'neutral', state: UNKNOWN_MOVE_STATE, txHash: null });
  // When external marks window covers height 7..9, withdrawal resolves cleanly to "done".
  const covered = walletMovements([r2e], 'self', [], { marks: [queued, processed], fromHeight: 1, toHeight: 20 });
  expect(covered[0]).toMatchObject({ tone: 'settled', state: 'done', txHash: '0xabc' });
  // When withdrawal falls outside the external marks window, never attach a later batch txHash or say "not sent yet".
  const uncovered = walletMovements([r2e], 'self', [], { marks: [queued, processed], fromHeight: 50, toHeight: 100, allowOwnFallback: false });
  expect(uncovered[0]).toMatchObject({ tone: 'neutral', state: UNKNOWN_MOVE_STATE, txHash: null });
  // Search-filtered page with settle_propose + SettlementRefused (dropped JBatchQueued/HankoBatchProcessed)
  // MUST NOT blame an earlier settled withdrawal as "not moved" when external marks do not cover it.
  const settle: RuntimeActivityEvent = {
    ...r2e, id: 'sp-7', height: 7, type: 'settlement', rawType: 'settle_propose', status: 'queued', subtitle: 'acct-1',
  };
  const refused: RuntimeActivityEvent = {
    ...r2e, id: 'sr-12', height: 12, type: 'settlement', rawType: 'SettlementRefused', status: 'rejected', subtitle: 'acct-1',
  };
  const searchFiltered = walletMovements([settle, refused], 'self', [], {
    marks: [], fromHeight: 50, toHeight: 100, allowOwnFallback: false,
  });
  expect(searchFiltered.find(row => row.id === 'sp-7')).toMatchObject({ tone: 'neutral', state: UNKNOWN_MOVE_STATE, txHash: null });
  // Search hits outside the scanned range cannot establish whether the first send was a fee bump.
  const staleQueuedBelow: RuntimeActivityEvent = {
    ...r2e, id: 'q-4', height: 4, rawType: 'JBatchQueued', status: 'sent', title: 'Batch queued',
  };
  const isolatedWindow = walletMovements([staleQueuedBelow, r2e], 'self', [], {
    marks: [queued, processed], fromHeight: 6, toHeight: 20, allowOwnFallback: false,
  });
  expect(isolatedWindow.find(row => row.id === 'r2e-7')).toMatchObject({ tone: 'neutral', state: UNKNOWN_MOVE_STATE, txHash: null });
  const previousEnd = { ...processed, id: 'previous-end', height: 6, txHash: '0x001' };
  const anchored = walletMovements([staleQueuedBelow, r2e], 'self', [], {
    marks: [previousEnd, queued, processed], fromHeight: 6, toHeight: 20, allowOwnFallback: false,
  });
  expect(anchored.find(row => row.id === 'r2e-7')).toMatchObject({ tone: 'settled', state: 'done', txHash: '0xabc' });
  // The end of a restored page is not proof that an earlier send never happened.
  const restored = safeMarksSlice({
    ...range, availability: 'partial', unavailableThroughHeight: 6, events: [processed, queued, previousEnd],
  });
  expect(restored).toMatchObject({ valid: true, fromHeight: 7, events: [processed, queued], nextBeforeHeight: null });
  expect(walletMovements([r2e], 'self', [], { ...restored, marks: restored.events })[0])
    .toMatchObject({ tone: 'neutral', txHash: null });
  const withoutOwnBoundary = walletMovements([r2e, queued, processed], 'self', [], {
    marks: [], fromHeight: 50, toHeight: 100, allowOwnFallback: true,
  });
  expect(withoutOwnBoundary.find(row => row.id === 'r2e-7')).toMatchObject({ tone: 'neutral', txHash: null });
  const ownResolved = walletMovements([previousEnd, r2e, queued, processed], 'self', [], {
    marks: [], fromHeight: 50, toHeight: 100, allowOwnFallback: true, ownFromHeight: 6,
  });
  expect(ownResolved.find(row => row.id === 'r2e-7')).toMatchObject({ tone: 'settled', state: 'done', txHash: '0xabc' });
  expect(needsEarlierBatchMark([previousEnd], 7, 7)).toBe(true);
  // A missing marks head still permits a complete unfiltered page to prove a terminal state.
  const ownDuringRead = (ownFromHeight: number) => walletMovements([r2e, queued, processed], 'self', [], {
    marks: [], fromHeight: Number.POSITIVE_INFINITY, toHeight: 0, allowOwnFallback: true, ownFromHeight,
  }).find(row => row.id === 'r2e-7');
  expect(ownDuringRead(1)).toMatchObject({ tone: 'settled', txHash: '0xabc' });
  expect(ownDuringRead(6)).toMatchObject({ tone: 'neutral', state: UNKNOWN_MOVE_STATE });
  // Merging duplicate marks keeps one copy sorted by height.
  expect(mergeBatchMarks([queued], [queued, processed])).toHaveLength(2);
  // The live head owns the record when a rollback reuses an event id.
  const changed = { ...processed, txHash: '0xdef' };
  expect(mergeBatchMarks([changed], [processed])).toEqual([changed]);
});

test('a fee bump for the previous batch cannot settle a later withdrawal', () => {
  const move: RuntimeActivityEvent = {
    ...swap('swap'), id: 'B', height: 7, type: 'j_batch', kind: 'onchain', rawType: 'r2e', status: 'queued',
  };
  const first = { ...move, id: 'queue-A', height: 5, rawType: 'JBatchQueued', status: 'recorded' };
  const bump = { ...first, id: 'bump-A', height: 8 };
  const paid = { ...first, id: 'paid-A', height: 9, rawType: 'HankoBatchProcessed', txHash: '0xaaa' };
  const result = (fromHeight: number, marks: RuntimeActivityEvent[], newest: boolean) =>
    walletMovements([move], 'self', [], { fromHeight, toHeight: 11, marks, newest })[0];
  expect(result(6, [bump, paid], true)).toMatchObject({ tone: 'neutral', txHash: null });
  expect(result(5, [first, bump, paid], true)).toMatchObject({ state: 'not sent yet', txHash: null });
  expect(result(5, [first, bump, paid], false)).toMatchObject({ tone: 'neutral', txHash: null });
  const second = { ...first, id: 'queue-B', height: 10 };
  const done = { ...paid, id: 'paid-B', height: 11, txHash: '0xbbb' };
  expect(result(5, [first, bump, paid, second, done], false)).toMatchObject({ tone: 'settled', txHash: '0xbbb' });
});

test('batch status excludes unscanned frames, a split frame and a tip newer than the marks page', () => {
  const first = { ...swap('swap'), height: 40 };
  const last = { ...swap('swap'), height: 38 };
  const page = { events: [first, last], fromHeight: 38, toHeight: 40, latestHeight: 40, limit: 3 };
  expect(batchCoverage(page, 40)).toMatchObject({ fromHeight: 38, newest: true });
  expect(batchCoverage(page, 41).newest).toBe(false);
  expect(batchCoverage({ ...page, latestHeight: 42 }, 40).newest).toBe(false);
  expect(batchCoverage({ ...page, limit: 2 }, 40)).toEqual({ events: [first], fromHeight: 39, newest: true });
  expect(batchCoverage({ ...page, limit: 1, events: [first] }, 40).fromHeight).toBe(41);
  expect(batchCoverage({ ...page, events: [], fromHeight: 0 }, 40).fromHeight).toBeGreaterThan(40);
});

test('after rollback a prior batch window cannot block the next read or shadow the new head', () => {
  const cache = createAdapterReadCache();
  cache.observeHeight(3_000);
  const scope = String(cache.generation());
  const prior = { scope, fromHeight: 1, toHeight: 2_000 };
  const head = { fromHeight: 2_001, toHeight: 3_000 };
  expect(attachedBatchHistory(prior, scope, head)).toBe(prior);
  expect(attachedBatchHistory(prior, scope, { fromHeight: 901, toHeight: 1_900 })).toBeNull();
  expect(attachedBatchHistory(prior, scope, { fromHeight: 2_002, toHeight: 3_000 })).toBeNull();
  cache.observeHeight(1_900);
  cache.observeHeight(3_000);
  expect(attachedBatchHistory(prior, String(cache.generation()), head)).toBeNull();
});

test('a distant page uses the same six reads around the activity, with no claim over the gap', () => {
  // Inclusive cursor 6,006 can reach H7 on the last read. H6,007 cannot.
  expect(historicalBatchCursor(6_006, 20, 7)).toBeNull();
  expect(historicalBatchCursor(6_007, 20, 7)).toBe(520);
  expect(historicalBatchCursor(30_000, 20, null)).toBeNull();
  const event = { ...swap('swap'), height: 7 };
  const window = batchCoverage({ events: [event], fromHeight: 1, toHeight: 520, latestHeight: 30_000, limit: 500 }, 30_000);
  expect(window.newest).toBe(false);
});

test('advancing the head preserves adjacent evidence and the lower cursor without filling a gap', () => {
  const event = { ...swap('swap'), rawType: 'JBatchQueued', id: 'sent', height: 8 };
  const initial: BatchWindow = {
    scope: 'a', fromHeight: 6, toHeight: 9, nextBeforeHeight: 5,
    marks: [event], attemptedFor: 7, error: null,
  };
  const next = { ...initial, fromHeight: 9, toHeight: 12, nextBeforeHeight: 8, attemptedFor: null, marks: [] };
  const advanced = advanceBatchWindow(initial, next);
  expect(advanced).toMatchObject({ fromHeight: 6, toHeight: 12, nextBeforeHeight: 5, attemptedFor: 7, marks: [event] });
  expect(advanceBatchWindow(initial, { ...next, fromHeight: 11 }).marks).toEqual([]);
  expect(advanceBatchWindow(initial, { ...next, scope: 'b' }).marks).toEqual([]);
  expect(advanceBatchWindow(advanced, initial)).toBe(initial);
});

test('six backward reads are shared by the same and newer moves until an older page is opened', async () => {
  const reads: number[] = [];
  const older = await readEarlierBatchWindow('self', 9_000, 3_100, async cursor => {
    reads.push(cursor);
    return { events: [], limit: 500, fromHeight: cursor - 999, toHeight: cursor, nextBeforeHeight: cursor - 1_000 };
  }, batchMarks);
  expect(reads).toEqual([9_000, 8_000, 7_000, 6_000, 5_000, 4_000]);
  expect(older).toMatchObject({ fromHeight: 3_001, toHeight: 9_000, nextBeforeHeight: 3_000 });
  expect(earlierBatchCursor(older, 3_100)).toBeNull();
  expect(earlierBatchCursor(older, 4_000)).toBeNull();
  expect(earlierBatchCursor(older, 3_050)).toBe(3_000);
});

test('a late success or failure joins only its original contiguous batch window', async () => {
  const mark = (height: number, rawType: string) => ({ ...swap('swap'), id: String(height), height, rawType });
  const prior = mark(6, 'HankoBatchProcessed');
  const queued = mark(12, 'JBatchQueued');
  const done = mark(18, 'HankoBatchProcessed');
  const head: BatchWindow = {
    scope: 'self', marks: [queued], fromHeight: 11, toHeight: 15, nextBeforeHeight: 10, attemptedFor: null, error: null,
  };
  const pending = readEarlierBatchWindow(head.scope, 10, 7, async () => ({
    events: [prior], limit: 500, fromHeight: 6, toHeight: 10, nextBeforeHeight: 5,
  }), batchMarks);
  const failed = readEarlierBatchWindow(head.scope, 10, 7, async () => { throw new Error('offline'); }, batchMarks);
  const slid = advanceBatchWindow(head, { ...head, marks: [done], fromHeight: 14, toHeight: 20, nextBeforeHeight: 13 });
  const jump = { ...head, marks: [], fromHeight: 25, toHeight: 30, nextBeforeHeight: 24 };
  const restarted = advanceBatchWindow(slid, jump);
  const success = await pending;
  const failure = await failed;
  if (!success || !failure) throw new Error('Expected both reads to finish');
  expect(attachBatchWindow(slid, success)).toMatchObject({ fromHeight: 6, toHeight: 20, marks: [prior, queued, done] });
  expect(attachBatchWindow(slid, failure)).toMatchObject({ fromHeight: 11, toHeight: 20, marks: [queued, done], error: 'offline' });
  expect(attachBatchWindow(restarted, success)).toBe(jump);
  expect(attachBatchWindow(restarted, failure)).toBe(jump);
  expect(earlierBatchCursor(restarted, 7)).toBe(24);
  expect(attachBatchWindow(slid, { ...success, scope: 'another wallet' })).toBe(slid);
});

test('a gap, cancellation or restore boundary stops a backward scan immediately', async () => {
  const reads: number[] = [];
  const gap = await readEarlierBatchWindow('self', 20, 7, async cursor => {
    reads.push(cursor);
    return { events: [], limit: 500, fromHeight: 1, toHeight: 19, nextBeforeHeight: null, availability: 'complete', unavailableThroughHeight: 0 };
  }, batchMarks);
  expect(gap).toMatchObject({ fromHeight: 21, marks: [] });
  expect(earlierBatchCursor(gap, 7)).toBeNull();
  const restored = await readEarlierBatchWindow('self', 20, 7, async cursor => {
    reads.push(cursor);
    return { events: [], limit: 500, fromHeight: 5, toHeight: 20, nextBeforeHeight: 4, availability: 'partial', unavailableThroughHeight: 4 };
  }, batchMarks);
  expect(restored).toMatchObject({ fromHeight: 5, nextBeforeHeight: null });
  expect(reads).toEqual([20, 20]);
  expect(await readEarlierBatchWindow('self', 20, 7, async () => null, batchMarks)).toBeNull();
});
