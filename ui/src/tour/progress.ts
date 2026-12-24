import { create } from 'zustand';
import { isRecord } from '@xln/core/support/boundary-guards';
import { useApp } from '../runtime/store';
import { TUTORIALS, tutorialOf } from './tutorials';
import type { Tutorial } from './step';

/** What the wallet had when the step was opened. It is kept, so that a reload in the middle of a step loses nothing. */
type Mark = { height: number; value: string };
export type Place = { step: string; done: string[]; result: string; mark?: Mark | undefined };
type Progress = { active: boolean; tutorial: Tutorial['id'] | null; places: Partial<Record<Tutorial['id'], Place>> };

const KEY = 'xln-ui-tutorial';
const START: Progress = { active: false, tutorial: null, places: {} };

const isPlace = (value: unknown): value is Place =>
  isRecord(value) && typeof value['step'] === 'string' && typeof value['result'] === 'string' &&
  Array.isArray(value['done']) && value['done'].every(step => typeof step === 'string') &&
  (value['mark'] === undefined || (isRecord(value['mark']) && Number.isSafeInteger(value['mark']['height']) && /^-?\d+$/.test(String(value['mark']['value']))));
const isProgress = (value: unknown): value is Progress =>
  isRecord(value) && typeof value['active'] === 'boolean' && (value['tutorial'] === null || TUTORIALS.some(({ id }) => id === value['tutorial'])) &&
  isRecord(value['places']) && Object.values(value['places']).every(isPlace);
/** Unknown progress starts the tutorial over: help must never keep a wallet closed. */
function readWallets(): Record<string, Progress> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return isRecord(stored) && Object.values(stored).every(isProgress) ? stored as Record<string, Progress> : {};
  } catch {
    return {};
  }
}

/** Every wallet has its own place in both tutorials. */
export const useTour = create<{ collapsed: boolean; wallets: Record<string, Progress> }>(() => ({ collapsed: false, wallets: readWallets() }));

const progressNow = (): Progress => useTour.getState().wallets[useApp.getState().activeVaultId ?? ''] ?? START;
export function useTourProgress(): Progress {
  const vaultId = useApp(s => s.activeVaultId) ?? '';
  return useTour(s => s.wallets[vaultId]) ?? START;
}
export const placeIn = (progress: Progress, tutorial: Tutorial): Place =>
  progress.places[tutorial.id] ?? { step: tutorial.steps[0].id, done: [], result: '' };

function save(change: Partial<Progress>): void {
  const vaultId = useApp.getState().activeVaultId;
  if (!vaultId) return;
  const wallets = { ...useTour.getState().wallets, [vaultId]: { ...progressNow(), ...change } };
  localStorage.setItem(KEY, JSON.stringify(wallets));
  useTour.setState({ wallets, collapsed: false });
}
const savePlace = (tutorial: Tutorial, place: Place): void =>
  save({ active: true, tutorial: tutorial.id, places: { ...progressNow().places, [tutorial.id]: place } });

export const setTourActive = (active: boolean): void => save({ active });
export const setTourCollapsed = (collapsed: boolean): void => useTour.setState({ collapsed });
/** Shows the choice between the tutorials again; the place in each of them stays. */
export const chooseTutorial = (tutorial: Tutorial['id'] | null): void => save({ active: true, tutorial });
export const restartTutorial = (tutorial: Tutorial): void => savePlace(tutorial, { step: tutorial.steps[0].id, done: [], result: '' });

export const openTourStep = (tutorial: Tutorial, step: string): void =>
  savePlace(tutorial, { step, done: placeIn(progressNow(), tutorial).done, result: '' });
export const markTourStep = (tutorial: Tutorial, mark: Mark): void =>
  savePlace(tutorial, { ...placeIn(progressNow(), tutorial), mark });

export const FINISH = 'finish';
/** After a step comes the next one that is still open. A skipped group is skipped as a whole. */
export function leaveTourStep(tutorial: Tutorial, step: string, completed: boolean, result = ''): void {
  const { done: before } = placeIn(progressNow(), tutorial);
  const at = tutorial.steps.findIndex(entry => entry.id === step);
  const group = completed ? undefined : tutorial.steps[at]?.group;
  const done = completed && !before.includes(step) ? [...before, step] : before;
  const next = tutorial.steps.slice(at + 1).find(entry => !done.includes(entry.id) && (!group || entry.group !== group));
  savePlace(tutorial, { step: next?.id ?? FINISH, done, result });
}

export const activeTutorial = (progress: Progress): Tutorial | null => progress.tutorial ? tutorialOf(progress.tutorial) : null;
