import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { switchActiveEntity } from './entities';
import { useApp } from './store';

/** A form that its owner left by choosing another Entity: where it stands and what was typed into it. */
export type OpenForm = { to: string; answers: ReadonlyMap<string, unknown> };

/** The answers of the form on the screen now, by the name that the form gives them. */
const onScreen = new Map<string, unknown>();
let sending = false;
/** What the next form of this Entity starts with. Each answer is taken once, so a sent form never comes back filled in. */
let returning: { entityId: string; answers: Map<string, unknown> } | null = null;

/** A committed event can arrive after the Entity switches but before its form mounts again. */
export function activeAnswer<T>(name: string): T | undefined {
  const pending = returning?.entityId === useApp.getState().activeEntityId ? returning?.answers : undefined;
  return (pending?.has(name) ? pending : onScreen).get(name) as T | undefined;
}

/** Like useState, for an answer that waits while its owner looks at another Entity. */
export function useAnswer<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => {
    const waits = returning?.entityId === useApp.getState().activeEntityId ? returning?.answers : undefined;
    if (waits?.has(name)) return waits.get(name) as T;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  useEffect(() => { returning?.answers.delete(name); }, [name]);
  useEffect(() => {
    onScreen.set(name, value);
    return () => { onScreen.delete(name); };
  }, [name, value]);
  return [value, setValue];
}

/** A form that is being sent is not kept: coming back filled in, it would invite a second payment. */
export function useSending(now: boolean): void {
  useEffect(() => {
    sending = now;
    return () => { sending = false; };
  }, [now]);
}

/** Pages that show the same thing for every Entity. Any other one belongs to the Entity that is left. */
const SHARED_PAGES = new Set(['/activity', '/batch', '/assets', '/manage', '/sovereignty', '/ownership', '/jurisdictions', '/settings']);

/**
 * Look at another Entity of this wallet. Its own form comes back if it left one open, and the form on the screen waits
 * for the way back. No answer ever moves to another Entity: an amount or a payee of one network means nothing on another.
 */
export function useSwitchEntity(): (entityId: string, to?: string | null) => void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return (entityId, to) => {
    const { activeEntityId: from, keptForms } = useApp.getState();
    const next = entityId.toLowerCase();
    if (from === next) {
      if (typeof to === 'string') navigate(to);
      return;
    }
    const { [next]: back, ...rest } = keptForms;
    // An explicit target route skips restoring another saved screen so nothing races or leaks onto it.
    const explicitTarget = to !== undefined;
    const others: Record<string, OpenForm> = explicitTarget ? { ...keptForms } : rest;
    if (from && onScreen.size > 0 && !sending) others[from] = { to: pathname + search, answers: new Map(onScreen) };
    returning = !explicitTarget && back ? { entityId: next, answers: new Map(back.answers) } : null;
    switchActiveEntity(next);
    useApp.setState(state => ({ keptForms: others, screenVisit: state.screenVisit + 1 }));
    if (to === null) return;
    navigate(to ?? back?.to ?? (SHARED_PAGES.has(pathname) ? pathname : '/'));
  };
}
