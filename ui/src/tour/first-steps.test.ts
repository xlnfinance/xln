import { expect, test } from 'bun:test';
import { account, company, context, done, owner, step, wallet } from './fixtures';
import { FINISH, FIRST_STEPS } from './first-steps';
import { MORE_LESSONS, TOUR_STEPS, type TourContext } from './steps';

const hub = account({ label: 'Harbour Bank' });
const funded = (changes: Partial<TourContext> = {}) => context({ wallet: wallet({ frameHeight: 11, accounts: [hub] }), ...changes });
const screen = (shown: string[], values: Record<string, string> = {}): TourContext['dom'] => ({
  has: id => shown.includes(id), value: id => values[id] ?? '', text: () => '',
});

test('the default path is six steps in plain words that name the real hub and say what they wait for', () => {
  expect(FIRST_STEPS.map(row => row.id)).toEqual(['faucet', 'pay', 'request', 'trade', 'history', 'evidence']);
  const filled = { 'pay-to': 'Harbour Bank', 'pay-amount': '25', 'receive-amount': '5', 'swap-give': '20' };
  for (const row of FIRST_STEPS) for (const pathname of ['/', '/pay', '/receive', '/swap', '/activity', '/sovereignty', '/manage'])
    for (const dom of [screen([]), screen(['nav-home', 'nav-activity']), screen(['nav-home'], filled)]) {
      const guidance = row.guide(funded({ pathname, dom }));
      expect(guidance.text).not.toMatch(/\bH\d\b|L1|channel|runtime|frame|HTLC|hashlock|watching/i);
      expect(guidance.waiting).toStartWith('Waiting for ');
      expect(guidance.target).not.toBe('');
    }
  expect(step('pay').guide(funded()).text).toContain('$25 of play money to Harbour Bank');
});

test('every other lesson stays reachable, explained, and says what completes it', () => {
  expect(MORE_LESSONS).toHaveLength(19);
  expect(TOUR_STEPS).toHaveLength(26);
  for (const lesson of MORE_LESSONS) {
    for (const part of [lesson.title, lesson.value, lesson.prerequisite, lesson.example, lesson.outcome, lesson.guide(context()).text])
      expect(part?.trim().length ?? 0).toBeGreaterThan(0);
    expect(lesson.guide(context()).waiting !== '').toBe(Boolean(lesson.done));
  }
});

test('the summary counts only what was done', () => {
  expect(FINISH.guide(context({ stepsDone: 2 })).text).toStartWith('You completed 2 of 6 steps.');
  expect(FINISH.guide(context({ stepsDone: 6 })).text).toStartWith('You completed all 6 steps.');
});

test('a payment link, a receipt and a backup each need the real result from this wallet', () => {
  expect(done('request', context({ sharedLink: { entityId: owner, amount: 5_000_000n } }))).toBe(true);
  expect(done('request', context({ sharedLink: { entityId: owner, amount: 0n } }))).toBe(false);
  expect(done('request', context({ sharedLink: { entityId: company, amount: 5_000_000n } }))).toBe(false);
  expect(done('history', context({ pathname: '/activity', dom: screen(['activity-receipt']) }))).toBe(true);
  expect(done('history', context({ pathname: '/activity', dom: screen(['activity-row']) }))).toBe(false);
  expect(done('evidence', context({ pathname: '/sovereignty' }))).toBe(false);
});

test('a step goes on from the page that its layout leads to', () => {
  expect(step('faucet').guide(funded({ pathname: '/assets' })).target).toBe('faucet-offchain');
  // The column of a wide screen names Security. On a phone only the page of the Accounts does.
  expect(step('evidence').guide(funded({ pathname: '/manage', dom: screen(['nav-sovereignty']) })).target).toBe('nav-sovereignty');
  expect(step('evidence').guide(funded({ pathname: '/manage', dom: screen(['manage-sovereignty']) })).target).toBe('manage-sovereignty');
});

test('an unknown payee keeps the guide on the payee, not on the amount', () => {
  const dom = screen(['pay-handle-unresolved'], { 'pay-to': 'nobody' });
  expect(step('pay').guide(funded({ pathname: '/pay', dom })).target).toBe('pay-to');
});

test('a placed order says it waits instead of asking for the amount again', () => {
  expect(step('trade').guide(funded({ pathname: '/swap', tradePlaced: true, dom: screen([]) })).text).toContain('Your order is placed.');
  expect(step('trade').guide(funded({ pathname: '/swap', dom: screen([]) })).target).toBe('swap-give');
});
