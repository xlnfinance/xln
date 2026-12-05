import { expect, test } from 'bun:test';
import { account, context, step, wallet } from './fixtures';
import { tourMascotState, tourProgressDots } from './mascot';
import { TOUR_STEPS } from './steps';

test('every tour chapter has plain-English explanation and full guide details', () => {
  const ctx = context();
  expect(TOUR_STEPS.length).toBe(25);
  for (const chapter of TOUR_STEPS) {
    expect(chapter.title.trim().length).toBeGreaterThan(0);
    expect(chapter.value?.trim().length ?? 0).toBeGreaterThan(0);
    expect(chapter.prerequisite?.trim().length ?? 0).toBeGreaterThan(0);
    expect(chapter.example?.trim().length ?? 0).toBeGreaterThan(0);
    expect(chapter.outcome?.trim().length ?? 0).toBeGreaterThan(0);
    expect(chapter.instruction(ctx).trim().length).toBeGreaterThan(0);
  }
});

test('mascot celebrates completed steps, watches live exercises, and warns on missing setup', () => {
  const faucet = step('faucet');
  const pay = step('pay');
  const balance = step('balance');
  const finish = step('finish');

  const noAccountFaucet = tourMascotState(faucet, context({ pathname: '/' }), null);
  expect(noAccountFaucet.mood).toBe('idle');
  expect(noAccountFaucet.bubble).toContain('hub channel');

  const readyFaucet = tourMascotState(faucet, context({ pathname: '/', wallet: wallet({ accounts: [account()] }) }), null);
  expect(readyFaucet.mood).toBe('watching');
  expect(readyFaucet.status).toBe('watching');
  expect(readyFaucet.statusLabel).toBe('watching...');
  expect(readyFaucet.bubble).toContain('zero L1 gas');

  const afterFaucet = tourMascotState(pay, context({ pathname: '/' }), 'faucet');
  expect(afterFaucet.mood).toBe('celebrate');
  expect(afterFaucet.bubble).toContain('100 test USDC');

  const paying = tourMascotState(
    pay,
    context({ pathname: '/pay', dom: { has: () => false, value: id => (id === 'pay-to' ? 'H2' : '25'), text: () => '' } }),
    null,
  );
  expect(paying.mood).toBe('watching');
  expect(paying.bubble).toContain('watching your payment');

  const receiptReady = tourMascotState(
    pay,
    context({ pathname: '/pay', dom: { has: id => id === 'receipt-open', value: () => '', text: () => '' } }),
    null,
  );
  expect(receiptReady.mood).toBe('celebrate');
  expect(receiptReady.bubble).toContain('zero L1 gas');

  const caution = tourMascotState(step('shares'), context(), null);
  expect(caution.mood).toBe('caution');
  expect(caution.status).toBe('caution');
  expect(caution.statusLabel).toBe('needs setup');

  const reading = tourMascotState(balance, context(), null);
  expect(reading.status).toBe('reading');
  expect(reading.statusLabel).toBe('reading');

  const done = tourMascotState(finish, context(), null);
  expect(done.mood).toBe('celebrate');
  expect(done.status).toBe('complete');
  expect(done.statusLabel).toBe('complete');
});

test('progress dots map every chapter cleanly onto 6 stage milestones', () => {
  expect(tourProgressDots(0, 25)).toEqual({ count: 6, active: 0 });
  expect(tourProgressDots(24, 25)).toEqual({ count: 6, active: 5 });
  for (let i = 0; i < 25; i++) {
    const dots = tourProgressDots(i, 25);
    expect(dots.active).toBeGreaterThanOrEqual(0);
    expect(dots.active).toBeLessThan(dots.count);
  }
});
