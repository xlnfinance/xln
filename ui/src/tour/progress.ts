import { create } from 'zustand';
import { isRecord } from '@xln/core/support/boundary-guards';
import { useApp } from '../runtime/store';
import { useTourObservations } from './observations';
import { FIRST_STEPS } from './first-steps';
import { TOUR_STEPS } from './steps';

/** One wallet's place in the guide. Another wallet starts its own; nothing carries over. */
type Progress = { step: string; done: string[] };

const KEY = 'xln-ui-tour-progress';
const START: Progress = { step: 'faucet', done: [] };

const isProgress = (value: unknown): value is Progress =>
  isRecord(value) && typeof value['step'] === 'string' && Array.isArray(value['done']) && value['done'].every(step => typeof step === 'string');
const isProgressByWallet = (value: unknown): value is Record<string, Progress> =>
  isRecord(value) && Object.values(value).every(isProgress);
/** Unknown progress starts the guide over: help text must never keep a wallet closed. */
const readWallets = (): Record<string, Progress> => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return isProgressByWallet(stored) ? stored : {};
  } catch {
    return {};
  }
};

export const useTour = create<{ active: boolean; collapsed: boolean; wallets: Record<string, Progress> }>(() => ({
  active: false,
  collapsed: false,
  wallets: readWallets(),
}));

const walletKey = (vaultId: string | null): string => vaultId ?? 'none';
const progressOf = (): Progress => useTour.getState().wallets[walletKey(useApp.getState().activeVaultId)] ?? START;

export function useTourProgress(): Progress {
  const key = walletKey(useApp(s => s.activeVaultId));
  return useTour(s => s.wallets[key]) ?? START;
}

/** A link or a file made before a step opened does not complete it. */
function save(progress: Progress): void {
  useTourObservations.setState({ sharedLink: undefined, exported: undefined });
  const wallets = { ...useTour.getState().wallets, [walletKey(useApp.getState().activeVaultId)]: progress };
  localStorage.setItem(KEY, JSON.stringify(wallets));
  useTour.setState({ wallets });
}

export const setTourActive = (active: boolean): void => useTour.setState({ active, collapsed: false });
export const toggleTourCollapsed = (): void => useTour.setState(state => ({ collapsed: !state.collapsed }));

export function openTourStep(step: string): void {
  save({ ...progressOf(), step });
  setTourActive(true);
}

export function restartTour(): void {
  save(START);
  setTourActive(true);
}

export const tourStepOpen = (step: string): boolean => useTour.getState().active && progressOf().step === step;

/** First steps lead to the next one still open, then to the summary. Lessons follow each other. */
export function leaveTourStep(step: string, completed: boolean): void {
  const { done: before } = progressOf();
  const first = FIRST_STEPS.findIndex(entry => entry.id === step);
  const done = completed && first >= 0 && !before.includes(step) ? [...before, step] : before;
  const later = first >= 0
    ? FIRST_STEPS.slice(first + 1).find(entry => !done.includes(entry.id))
    : TOUR_STEPS[TOUR_STEPS.findIndex(entry => entry.id === step) + 1];
  save({ step: later?.id ?? 'finish', done });
}
