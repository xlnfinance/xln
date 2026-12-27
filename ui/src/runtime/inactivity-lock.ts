import { useEffect, useRef } from 'react';
import { useApp } from './store';

export const INACTIVITY_LOCK_MAX_MINUTES = 10_080;
export const INACTIVITY_LOCK_CHECK_MS = 5_000;
const POINTER_MOVE_THROTTLE_MS = 2_000;

export const INACTIVITY_LOCK_PRESETS = [0, 5, 15, 30, 60, 240, 1440] as const;

export function normalizeInactivityLockMinutes(value: unknown): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(num) || !Number.isInteger(num) || num <= 0) return 0;
  return Math.min(INACTIVITY_LOCK_MAX_MINUTES, num);
}

/** Pure check: `0` (default) disables auto-locking entirely. */
export function shouldLockForInactivity(nowMs: number, lastActiveMs: number, lockMinutes: number): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(lastActiveMs) || !Number.isFinite(lockMinutes)) return false;
  if (lockMinutes <= 0) return false;
  return nowMs - lastActiveMs >= lockMinutes * 60_000;
}

/**
 * Locks only the UI screen after inactivity while keeping the embedded Runtime,
 * P2P transport, and incoming payment reception active in the background.
 */
export function useInactivityLock(connected: boolean): void {
  const lockMinutes = useApp(s => s.inactivityLockMinutes);
  const uiLocked = useApp(s => s.uiLocked);
  const setUiLocked = useApp(s => s.setUiLocked);
  const lastActiveRef = useRef(Date.now());
  const lastPointerMoveRef = useRef(0);

  useEffect(() => {
    if (!connected || lockMinutes <= 0 || uiLocked) return;
    lastActiveRef.current = Date.now();
    lastPointerMoveRef.current = 0;

    const check = (): boolean => {
      if (shouldLockForInactivity(Date.now(), lastActiveRef.current, lockMinutes)) {
        setUiLocked(true);
        return true;
      }
      return false;
    };
    const markActive = (): void => {
      if (check()) return;
      lastActiveRef.current = Date.now();
    };
    const markPointerMove = (): void => {
      const now = Date.now();
      if (now - lastPointerMoveRef.current < POINTER_MOVE_THROTTLE_MS) return;
      if (check()) return;
      lastPointerMoveRef.current = now;
      lastActiveRef.current = now;
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') check();
    };

    const events: ReadonlyArray<readonly [keyof WindowEventMap, () => void]> = [
      ['pointerdown', markActive],
      ['keydown', markActive],
      ['wheel', markActive],
      ['touchstart', markActive],
      ['pointermove', markPointerMove],
    ];
    for (const [name, handler] of events) {
      window.addEventListener(name, handler, { passive: true });
    }
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(check, INACTIVITY_LOCK_CHECK_MS);

    return () => {
      for (const [name, handler] of events) {
        window.removeEventListener(name, handler);
      }
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [connected, lockMinutes, uiLocked, setUiLocked]);
}
