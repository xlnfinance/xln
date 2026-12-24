import { beforeEach, expect, test } from 'bun:test';

const load = async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { useApp } = await import('../store');
  const { noticeOrderWaits } = await import('./order-notice');
  const { outcomeNotice } = await import('./outcomes');
  const fill = (offerId: string): void => {
    const notice = outcomeNotice({
      runtimeId: 'runtime', height: 7, name: 'SwapFilled',
      data: { entityId: 'me', makerEntityId: 'me', offerId, giveTokenId: 1, wantTokenId: 2, giveAmount: '5', wantAmount: '3', feeAmount: '1', remainingGiveAmount: '0' },
    }, (tokenId, amount) => `${amount} #${tokenId}`)!;
    useApp.getState().toast(notice.text, notice.kind, notice.key);
  };
  const shown = () => useApp.getState().toasts.map(toast => toast.text);
  return { useApp, noticeOrderWaits, fill, shown };
};

beforeEach(async () => (await load()).useApp.getState().clearToasts());

test('the fill of an order takes the place of the notice that it waits', async () => {
  const { noticeOrderWaits, fill, shown } = await load();
  noticeOrderWaits('a', 'Order a placed');
  noticeOrderWaits('b', 'Order b placed');
  fill('a');
  expect(shown()).toEqual(['Order b placed', 'Order filled: 5 #1 → 2 #2.']);
});

test('an order that filled before its command returned is not said to wait', async () => {
  const { noticeOrderWaits, fill, shown } = await load();
  fill('a');
  noticeOrderWaits('a', 'Order a placed');
  expect(shown()).toEqual(['Order filled: 5 #1 → 2 #2.']);
});
