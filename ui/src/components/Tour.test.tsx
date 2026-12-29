import { expect, test } from 'bun:test';
import { prepareDom } from '../testing/dom';
import { owner, wallet } from '../testing/wallet';
import { BASIC_STEPS, openAccount } from '../tour/basic';
import type { TourContext } from '../tour/step';

prepareDom();

const screen = (shown: string[], changes: Partial<TourContext> = {}): TourContext => ({
  wallet: wallet(), pathname: '/', openingHub: false, events: [], before: 0n, gas: 1n, note: undefined, passed: () => false,
  vault: { kind: 'mnemonic', towers: 0, backsUp: false, safeAt: undefined, hasFile: false },
  dom: { has: id => shown.includes(id), value: () => '', text: () => '', expanded: () => false, pressed: () => false, ready: () => true },
  ...changes,
});
const step = (id: string) => BASIC_STEPS.find(entry => entry.id === id)!;

test('the tutorial waits for the hub that is being connected instead of asking for a second one', () => {
  expect(step('account').guide(screen(['home-open-account'], { openingHub: true })).target).toBe('');
  expect(step('account').guide(screen(['home-open-account'])).target).toBe('home-open-account');
});

test('a request that waits for the signature of the hub is not asked for again', () => {
  const unsigned = { counterpartyId: 'hub', label: 'H1', isHub: true, dispute: 'none', frameHeight: 0, tokens: [] } as unknown as TourContext['wallet']['accounts'][number];
  const asked = step('account').guide(screen(['home-open-account'], { wallet: wallet({ accounts: [unsigned] }) }));
  expect(asked.target).toBe('');
  expect(asked.text).toContain('still has to sign');
});

test('a form that sends the request does not ask for the hub a second time', () => {
  const sending = screen(['open-account-submit']);
  const chosen = { ...sending, dom: { ...sending.dom, value: () => 'hub', ready: () => false } };
  expect(step('account').guide(chosen)).toMatchObject({ target: 'open-account-submit', look: true });
  expect(step('account').guide({ ...chosen, dom: { ...chosen.dom, value: () => '' } }).target).toBe('open-account-choice');
});

test('a step that needs one certain hub names it once and stays quiet while that hub signs', () => {
  const h1 = { entityId: 'hub', label: 'H1' };
  const form = screen(['open-account-submit']);
  expect(openAccount(form, h1)).toMatchObject({ target: 'open-account-choice', text: 'Open this list and choose H1.' });
  // The list of the form forgets the hub as soon as the request makes a row.
  const row = { counterpartyId: 'hub', label: 'H1', isHub: true, dispute: 'none', frameHeight: 0, tokens: [] } as unknown as TourContext['wallet']['accounts'][number];
  expect(openAccount({ ...form, wallet: wallet({ accounts: [row] }) }, h1).target).toBe('');
  expect(openAccount({ ...form, openingHub: true }, h1).target).toBe('');
});

test('a control on another screen is reached through the entry that this screen shows', () => {
  expect(step('dispute').guide(screen(['nav-sovereignty'])).target).toBe('nav-sovereignty');
  expect(step('sign').guide(screen(['nav-more'])).target).toBe('nav-more');
  expect(step('sign').guide(screen(['nav-more', 'manage-batch'], { pathname: '/more' })).target).toBe('manage-batch');
  expect(step('pay').guide(screen(['back'], { pathname: '/swap' })).target).toBe('back');
});

test('a step ends on a record of this wallet, not on a record of another one', () => {
  const paid = (fromEntity: string) => screen([], { events: [{ height: 3, name: 'HtlcFinalized', data: { fromEntity } }] });
  expect(step('pay').done!(paid(owner))).toBe(true);
  expect(step('pay').done!(paid(`0x${'b'.repeat(64)}`))).toBe(false);
  expect(step('pay').done!(screen([]))).toBe(false);
});

test('the place is kept for each wallet, and one Skip leaves the whole dispute', async () => {
  const { useApp } = await import('../runtime/store');
  const progress = await import('../tour/progress');
  const { tutorialOf } = await import('../tour/tutorials');
  const basic = tutorialOf('basic');
  const at = (): string | undefined => progress.useTour.getState().wallets[useApp.getState().activeVaultId ?? '']?.places.basic?.step;
  const before = useApp.getState().activeVaultId;
  try {
    useApp.setState({ activeVaultId: 'one' });
    progress.openTourStep(basic, 'start');
    progress.leaveTourStep(basic, 'start', false);
    expect(at()).toBe('details');
    progress.openTourStep(basic, 'start');
    progress.leaveTourStep(basic, 'start', true);
    expect(at()).toBe('sign');
    useApp.setState({ activeVaultId: 'two' });
    expect(at()).toBeUndefined();
  } finally {
    useApp.setState({ activeVaultId: before });
  }
});

test('closing keeps the step and says so once, but not at the end', async () => {
  const { useApp } = await import('../runtime/store');
  const progress = await import('../tour/progress');
  const { tutorialOf } = await import('../tour/tutorials');
  const before = useApp.getState().activeVaultId;
  const step = () => progress.useTour.getState().wallets['three']?.places.basic?.step;
  try {
    useApp.setState({ activeVaultId: 'three' });
    progress.openTourStep(tutorialOf('basic'), 'swap');
    progress.setTourActive(false);
    expect([step(), progress.useTour.getState().kept > 0]).toEqual(['swap', true]);
    progress.setTourActive(true);
    expect([step(), progress.useTour.getState().kept]).toEqual(['swap', 0]);
    progress.openTourStep(tutorialOf('basic'), progress.FINISH);
    progress.setTourActive(false);
    expect(progress.useTour.getState().kept).toBe(0);
  } finally {
    useApp.setState({ activeVaultId: before });
  }
});

test('a payment answers the request on Receive only when the token, the amount and the words agree', async () => {
  const { answers } = await import('../runtime/financial/requested-payment');
  const invoice = { runtimeId: 'r', entityId: owner, tokenId: 2, amount: 5n, description: 'tea', fromHeight: 4 };
  const event = { runtimeId: 'r', height: 4, name: 'HtlcReceived' as const, data: { entityId: owner, toEntity: owner, tokenId: 2, amount: '5', description: 'tea' } };
  expect(answers(invoice, event)).toBe(true);
  expect(answers({ ...invoice, amount: 0n }, { ...event, data: { ...event.data, amount: '9' } })).toBe(true);
  for (const change of [{ tokenId: 1 }, { amount: '4' }, { description: '' }, { toEntity: 'x' }]) expect(answers(invoice, { ...event, data: { ...event.data, ...change } })).toBe(false);
  expect(answers(invoice, { ...event, height: 3 })).toBe(false);
});

test('every journal page is read, and a page with a gap is refused', async () => {
  const { readTourEvents } = await import('../tour/use-events');
  const page = (skip: number) => ({ read: async (_: string, query: { fromHeight: number; toHeight: number }) => ({
    fromHeight: query.fromHeight + skip, toHeight: Math.min(query.fromHeight + 1, query.toHeight), returned: 1,
    receipts: [{ height: query.fromHeight, logs: [{ message: 'SwapFilled', data: { entityId: owner } }] }] }) }) as never;
  expect((await readTourEvents(page(0), owner, 5, 9)).map(event => event.height)).toEqual([5, 7, 9]);
  expect(readTourEvents(page(1), owner, 5, 9)).rejects.toThrow('TUTORIAL_RECEIPT_RANGE_INVALID');
});
