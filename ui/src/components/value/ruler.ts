import { useId, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useApp } from '../../runtime/store';
import type { Position } from '../rcpan/position';
import { fit, reach, scaleOf, unitsPerPixel, type Report } from './scale';

/**
 * Every bar on the screen reports how far its money reaches, and all of them draw with the one answer.
 * The dollars for one pixel live in the settings, because a person can pin them.
 */
const reports = new Map<string, Report>();
const useOrigin = create<{ debt: bigint; credit: boolean }>(() => ({ debt: 0n, credit: false }));
let waiting = false;

function settle() {
  waiting = false;
  if (reports.size === 0) return;
  const { debt, credit, usdPerPx } = fit([...reports.values()]);
  const origin = useOrigin.getState();
  if (origin.debt !== debt || origin.credit !== credit) useOrigin.setState({ debt, credit });
  useApp.getState().fitScale(usdPerPx);
}

/** One answer for all bars of a commit, before the browser paints them. */
function report(id: string, bar: Report | null) {
  if (bar) reports.set(id, bar);
  else reports.delete(id);
  if (!waiting) queueMicrotask(settle);
  waiting = true;
}

useApp.subscribe((now, before) => {
  if (now.scaleMode === 'auto' && before.scaleMode !== 'auto') settle();
});

export const useUnitsPerPixel = () => unitsPerPixel(useApp(s => s.usdPerPx));

export function useRuler(position: Position) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  const { debt, money, credit } = reach(position);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const read = () => setWidth(element.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (width === 0) return;
    report(id, { debt, money, credit, width });
    return () => report(id, null);
  }, [id, debt, money, credit, width]);
  return { root, scale: scaleOf(useUnitsPerPixel(), useOrigin(), width) };
}
