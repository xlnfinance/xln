import { expect, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { deriveDelta } from '@xln/core/account/utils';
import { asTokenId } from '@xln/core/protocol/units';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountView, EntityCore } from '../../runtime/views';
import { prepareDom } from '../../testing/dom';

prepareDom();

const usdc = (units: number): bigint => BigInt(units) * 1_000_000n;
const NOW = new Date(2026, 11, 25, 14, 10).getTime();
const catalog: TokenCatalogEntry[] = [{ tokenId: asTokenId(1), symbol: 'USDC', name: 'USDC', decimals: asTokenDecimals(6) }];

/** The hub holds 100 as collateral and owes 400 more; `requested` of it was asked for at `at`. */
const account = (requested: bigint, { at = NOW - 60_000, byLeft = true, refund = false, doc = {}, ...view }: {
  at?: number; byLeft?: boolean; refund?: boolean; doc?: object; dispute?: AccountView['dispute'];
} = {}): AccountView => {
  const delta = {
    tokenId: asTokenId(1), collateral: usdc(100), ondelta: usdc(100), offdelta: usdc(400), leftCreditLimit: 0n, rightCreditLimit: usdc(1_000),
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
  };
  return {
    counterpartyId: 'hub', label: 'H1', isHub: true, isLeft: true, dispute: 'none', disputed: (view.dispute ?? 'none') !== 'none',
    tokens: [{ tokenId: 1, delta, derived: deriveDelta(delta as never, true), signed: usdc(500) }],
    ...view,
    doc: {
      state: {
        leftEntity: 'me', rightEntity: 'hub',
        requestedRebalance: new Map(requested > 0n ? [[1, requested]] : []),
        requestedRebalanceFeeState: new Map(requested > 0n ? [[1, { requestedAt: at, requestedByLeft: byLeft, ...(refund ? { refund: {} } : {}) }]] : []),
      },
      ...doc,
    },
  } as unknown as AccountView;
};
const waitsOf = async (view: AccountView, core: EntityCore | null = null, now = NOW) =>
  (await import('./waits')).accountWaits(view, core, catalog, now, undefined);

test('a collateral request moves exactly its own amount and says what, from whom and since when', async () => {
  const { USD_UNIT } = await import('../rcpan/position');
  expect(await waitsOf(account(usdc(320)))).toEqual([
    { part: 'risk', tokenId: 1, amount: 320n * USD_UNIT, still: false, text: 'Becoming collateral: 320.00 USDC. Waiting for H1 since 14:09.' },
  ]);
  // What they asked of this side is about the debt of this side.
  expect((await waitsOf(account(usdc(320), { byLeft: false })))[0]).toMatchObject({ part: 'owe', text: 'Becoming collateral: 320.00 USDC. Waiting for you to lock it since 14:09.' });
});

test('without a request, or when its fee goes back, nothing moves', async () => {
  expect(await waitsOf(account(0n))).toEqual([]);
  expect(await waitsOf(account(usdc(320), { refund: true }))).toEqual([]);
});

test('after the usual time the bar stands still and names since when', async () => {
  expect((await waitsOf(account(usdc(320), { at: NOW - 40 * 60_000 })))[0])
    .toMatchObject({ still: true, text: 'Not collateral yet: 320.00 USDC. H1 has not locked it since 13:30.' });
});

test('a dispute moves the whole bar with the words of the dispute window, and a closed one moves nothing', async () => {
  const { disputeProgress } = await import('../account/dispute-progress');
  const open = account(usdc(320), { dispute: 'active', doc: { activeDispute: { observedOnChain: true, startedByLeft: false, disputeTimeout: NOW / 1000 + 5400 } } });
  const waits = await waitsOf(open);
  expect(waits).toEqual([{ part: 'all', amount: 0n, still: false, text: disputeProgress(open, null, NOW, undefined)! }]);
  expect(waits[0]!.text).toBe('Dispute open, started by H1 · 1 h 30 min left to answer, until 15:40');
  expect(await waitsOf(account(usdc(320), { dispute: 'closed', doc: { status: 'disputed' } }))).toEqual([]);
});

test('the stripes lie on the awaited part only', async () => {
  const { waitSpans } = await import('./VisualValue');
  const parts = [{ kind: 'secured', amount: 100n, from: 0, to: 100 }, { kind: 'risk', amount: 400n, from: 100, to: 500 }] as const;
  const wait = { part: 'risk', amount: 320n, text: '', still: false } as const;
  expect(waitSpans([wait], parts, 1n)).toEqual([{ left: 100, width: 320, still: false }]);
  // Two waits lie one after the other and never outgrow their part.
  expect(waitSpans([wait, wait], parts, 1n)).toEqual([{ left: 100, width: 320, still: false }, { left: 420, width: 80, still: false }]);
  expect(waitSpans([{ ...wait, part: 'all' }], parts, 1n)).toEqual([{ left: 0, width: 500, still: false }]);
  expect(waitSpans([{ ...wait, part: 'owe' }], parts, 1n)).toEqual([]);
});

test('a screen reader hears the wait, and a row that yields its bar yields the words about one token', async () => {
  const { VisualValue } = await import('./VisualValue');
  const { samplePosition } = await import('../rcpan/position');
  const draw = (part: 'risk' | 'all', open: boolean) => renderToStaticMarkup(
    <VisualValue name="H1" value="$500.00" ownBar="closed" open={open} position={samplePosition(100n, 400n)} waits={[{ part, amount: 1n, text: 'Waiting for H1', still: false }]} />);
  expect(draw('risk', false)).toMatch(/aria-label="[^"]*Waiting for H1"/);
  expect(draw('risk', true)).not.toContain('Waiting for H1');
  expect(draw('all', true)).toContain('value-waits');
});
