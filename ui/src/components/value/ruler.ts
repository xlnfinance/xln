import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useApp } from '../../runtime/store';
import { fit, mostDebt, unitsPerPixel, type OnRuler } from './scale';

/**
 * Every bar on the screen reports its money and its width, and all of them draw with the one answer.
 * The answer lives in the settings as dollars for one pixel, because a person can pin it.
 */
const bars = new Map<string, OnRuler>();
let waiting = false;

function settle() {
  waiting = false;
  const shown = [...bars.values()];
  useApp.getState().fitScale(fit(shown), mostDebt(shown));
}

/** One answer for all bars of a commit, before the browser paints them. */
function changed() {
  if (!waiting) queueMicrotask(settle);
  waiting = true;
}

useApp.subscribe((now, before) => {
  if (now.scaleMode === 'auto' && before.scaleMode !== 'auto') changed();
});

export const useUnitsPerPixel = () => unitsPerPixel(useApp(s => s.usdPerPx));

export function useWidth() {
  const root = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const read = () => setWidth(element.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { root, width };
}

export function useOnRuler(assets: bigint, width: number, debt = 0n) {
  const id = useId();
  useLayoutEffect(() => {
    if (width === 0) return;
    bars.set(id, { assets, debt, width });
    changed();
    return () => {
      bars.delete(id);
      changed();
    };
  }, [id, assets, debt, width]);
}
