import { expect, mock, test } from 'bun:test';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
});
const app = { activeVaultId: 'anna' };
mock.module('../runtime/store', () => ({ useApp: { getState: () => app } }));
const { leaveTourStep, openTourStep, restartTour, tourStepOpen, useTour } = await import('./progress');

const progress = () => useTour.getState().wallets[app.activeVaultId];

test('each wallet keeps its own place; skipped steps and lessons never count as done', () => {
  openTourStep('faucet');
  leaveTourStep('faucet', true);
  leaveTourStep('pay', false);
  expect(progress()).toEqual({ step: 'request', done: ['faucet'] });

  app.activeVaultId = 'marco';
  expect(progress()).toBeUndefined();
  openTourStep('lending');
  leaveTourStep('lending', true);
  expect(progress()).toEqual({ step: 'borrow', done: [] });

  app.activeVaultId = 'anna';
  expect(tourStepOpen('request')).toBe(true);
  for (const step of ['request', 'trade', 'history', 'evidence']) leaveTourStep(step, true);
  // Pay was skipped: the summary opens with five of six, and finishing pay returns to it.
  expect(progress()).toEqual({ step: 'finish', done: ['faucet', 'request', 'trade', 'history', 'evidence'] });
  openTourStep('pay');
  leaveTourStep('pay', true);
  expect(progress()?.step).toBe('finish');
  expect(progress()?.done).toHaveLength(6);
  expect(JSON.parse(stored.get('xln-ui-tour-progress')!)).toEqual(useTour.getState().wallets);
  restartTour();
  expect(progress()).toEqual({ step: 'faucet', done: [] });
});
