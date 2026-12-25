import { create } from 'zustand';
import { isRecord } from '@xln/core/support/boundary-guards';
import { useApp } from '../runtime/store';
import { TUTORIALS, tutorialOf } from './tutorials';
import type { Tutorial } from './step';
import { isWalletNote, type WalletNote } from './wallet-note';

/** What the wallet had when the step was opened. It is kept, so that a reload in the middle of a step loses nothing. */
type Mark = { height: number; value: string };
export type Place = { step: string; done: string[]; result: string; mark?: Mark | undefined };
type Progress = { active: boolean; tutorial: Tutorial['id'] | null; places: Partial<Record<Tutorial['id'], Place>>; note?: WalletNote | undefined };

const KEY = 'xln-ui-tutorial';
const START: Progress = { active: false, tutorial: null, places: {} };

const isPlace = (value: unknown): value is Place =>
  isRecord(value) && typeof value['step'] === 'string' && typeof value['result'] === 'string' &&
  Array.isArray(value['done']) && value['done'].every(step => typeof step === 'string') &&
  (value['mark'] === undefined || (isRecord(value['mark']) && Number.isSafeInteger(value['mark']['height']) && /^-?\d+$/.test(String(value['mark']['value']))));
const isProgress = (value: unknown): value is Progress =>
  isRecord(value) && typeof value['active'] === 'boolean' && (value['tutorial'] === null || TUTORIALS.some(({ id }) => id === value['tutorial'])) &&
  isRecord(value['places']) && Object.values(value['places']).every(isPlace) && (value['note'] === undefined || isWalletNote(value['note']));
/** Unknown progress starts the tutorial over: help must never keep a wallet closed. */
function readWallets(): Record<string, Progress> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (!isRecord(stored)) return {};
    const entries = Object.entries(stored);
    if (!entries.every((entry): entry is [string, Progress] => isProgress(entry[1]))) return {};
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

/** Every wallet has its own place in both tutorials. */
export const useTour = create<{ wallets: Record<string, Progress>; kept: number }>(() => ({ wallets: readWallets(), kept: 0 }));

/** The wallet that the person has forgotten here to bring it back. Its place in the tutorial must outlive it. */
const awayVault = (wallets: Record<string, Progress>, { activeVaultId, vaults }: Pick<ReturnType<typeof useApp.getState>, 'activeVaultId' | 'vaults'>): string | null =>
  activeVaultId ? null : Object.entries(wallets).find(([id, entry]) =>
    entry.active && entry.note && ['wipe', 'restore'].includes(entry.places.basic?.step ?? '') && !vaults.some(vault => vault.id === id),
  )?.[0] ?? null;
export function useAwayVault(): string | null {
  const activeVaultId = useApp(s => s.activeVaultId);
  const vaults = useApp(s => s.vaults);
  return awayVault(useTour(s => s.wallets), { activeVaultId, vaults });
}
const vaultNow = (): string | null => useApp.getState().activeVaultId ?? awayVault(useTour.getState().wallets, useApp.getState());
const progressNow = (): Progress => useTour.getState().wallets[vaultNow() ?? ''] ?? START;
export function useTourProgress(): Progress {
  const away = useAwayVault();
  const vaultId = useApp(s => s.activeVaultId) ?? away ?? '';
  return useTour(s => s.wallets[vaultId]) ?? START;
}
export const placeIn = (progress: Progress, tutorial: Tutorial): Place =>
  progress.places[tutorial.id] ?? { step: tutorial.steps[0].id, done: [], result: '' };

function save(change: Partial<Progress>): void {
  const vaultId = vaultNow();
  if (!vaultId) return;
  const wallets = { ...useTour.getState().wallets, [vaultId]: { ...progressNow(), ...change } };
  localStorage.setItem(KEY, JSON.stringify(wallets));
  useTour.setState({ wallets });
}
const savePlace = (tutorial: Tutorial, place: Place): void =>
  save({ active: true, tutorial: tutorial.id, places: { ...progressNow().places, [tutorial.id]: place } });

/** Closing keeps the place, and `kept` lets the wallet say so once. At the end there is no place to go back to. */
export function setTourActive(active: boolean): void {
  const { tutorial, places } = progressNow();
  save({ active });
  useTour.setState({ kept: !active && tutorial && places[tutorial]?.step !== FINISH ? Date.now() : 0 });
}
export const forgetKept = (): void => useTour.setState({ kept: 0 });
/** Shows the choice between the tutorials again; the place in each of them stays. */
export const chooseTutorial = (tutorial: Tutorial['id'] | null): void => save({ active: true, tutorial });
export const restartTutorial = (tutorial: Tutorial): void => savePlace(tutorial, { step: tutorial.steps[0].id, done: [], result: '' });

export const openTourStep = (tutorial: Tutorial, step: string): void =>
  savePlace(tutorial, { step, done: placeIn(progressNow(), tutorial).done, result: '' });
export const markTourStep = (tutorial: Tutorial, mark: Mark): void =>
  savePlace(tutorial, { ...placeIn(progressNow(), tutorial), mark });

export const keepTourNote = (note: WalletNote): void => {
  if (JSON.stringify(note) !== JSON.stringify(progressNow().note)) save({ note });
};

export const FINISH = 'finish';
/** After a step comes the next one that is still open. A skipped group is skipped as a whole. */
export function leaveTourStep(tutorial: Tutorial, step: string, completed: boolean, result = ''): void {
  const { done: before } = placeIn(progressNow(), tutorial);
  const at = tutorial.steps.findIndex(entry => entry.id === step);
  const group = completed ? undefined : tutorial.steps[at]?.group;
  const done = completed && !before.includes(step) ? [...before, step] : before;
  const next = tutorial.steps.slice(at + 1).find(entry => !done.includes(entry.id) && (!group || entry.group !== group));
  savePlace(tutorial, { step: next?.id ?? FINISH, done, result });
  if (next?.id !== 'restore' && progressNow().note) save({ note: undefined });
}

export const activeTutorial = (progress: Progress): Tutorial | null => progress.tutorial ? tutorialOf(progress.tutorial) : null;
