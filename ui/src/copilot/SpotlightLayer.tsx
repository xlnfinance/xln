import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { selectorOf } from '../tour/target';
import { useCopilotStore, type CopilotSpotlight } from './store';

type Rect = Readonly<{ top: number; left: number; width: number; height: number }>;

const resolveGuideTarget = (id: string): HTMLElement | null => {
  const scope = document.querySelector<HTMLElement>('dialog[open]') ?? document;
  const explicit = scope.querySelector<HTMLElement>(`[data-guide-target=${JSON.stringify(id)}]`);
  if (explicit && (typeof explicit.checkVisibility !== 'function' || explicit.checkVisibility())) {
    return explicit;
  }
  const matched = scope.querySelectorAll<HTMLElement>(selectorOf(id));
  for (const node of matched) {
    if (typeof node.checkVisibility !== 'function' || node.checkVisibility()) return node;
  }
  return null;
};

/**
 * Non-intrusive DOM spotlighting layer driven strictly by explicit Copilot
 * actions. Uses native `popover="manual"` Top-Layer so highlights stay above
 * `<dialog>` modals and menus without synthesizing clicks or mutating inputs.
 */
export function SpotlightLayer() {
  const active = useCopilotStore(s => s.activeSpotlight);
  const walkthrough = useCopilotStore(s => s.activeWalkthrough);
  const setSpotlight = useCopilotStore(s => s.setSpotlight);
  const stepWalkthrough = useCopilotStore(s => s.stepWalkthrough);
  const clearWalkthrough = useCopilotStore(s => s.clearWalkthrough);
  const location = useLocation();
  const navigate = useNavigate();
  const ringRef = useRef<HTMLDivElement>(null);
  const calloutRef = useRef<HTMLElement>(null);
  const navigatedForRef = useRef<CopilotSpotlight | null>(null);
  const landedRouteRef = useRef(false);
  const [rect, setRect] = useState<Rect | null>(null);

  useEffect(() => {
    if (!active) {
      navigatedForRef.current = null;
      landedRouteRef.current = false;
      return;
    }
    if (!active.route) return;
    const targetPath = active.route.split(/[?#]/, 1)[0] || '/';
    if (navigatedForRef.current !== active) {
      navigatedForRef.current = active;
      landedRouteRef.current = location.pathname === targetPath;
      if (!landedRouteRef.current) {
        navigate(active.route);
      }
      return;
    }
    if (!landedRouteRef.current) {
      if (location.pathname === targetPath) {
        landedRouteRef.current = true;
      }
      return;
    }
    // User left the highlighted page after landing — never snap them back (ui-2-008).
    if (location.pathname !== targetPath) {
      clearWalkthrough();
    }
  }, [active, location.pathname, navigate, clearWalkthrough]);

  useEffect(() => {
    if (!active) {
      setRect(null);
      return;
    }
    let scheduled = 0;
    let scrolled = false;
    const measure = (): void => {
      scheduled = 0;
      const node = resolveGuideTarget(active.target);
      if (node) {
        if (!scrolled) {
          scrolled = true;
          node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        }
        const box = node.getBoundingClientRect();
        setRect(prev => {
          const next = { top: box.top - 4, left: box.left - 4, width: box.width + 8, height: box.height + 8 };
          return prev && prev.top === next.top && prev.left === next.left && prev.width === next.width && prev.height === next.height
            ? prev
            : next;
        });
      } else {
        setRect(null);
      }
    };
    const schedule = (): void => {
      if (!scheduled) scheduled = window.requestAnimationFrame(measure);
    };
    measure();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'hidden', 'style', 'class'] });
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') clearWalkthrough();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      if (scheduled) window.cancelAnimationFrame(scheduled);
      observer.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('keydown', onKey);
    };
  }, [active, clearWalkthrough]);

  useEffect(() => {
    const layers = [ringRef.current, calloutRef.current];
    for (const layer of layers) {
      if (layer && typeof layer.showPopover === 'function') {
        try {
          if (!layer.matches(':popover-open')) layer.showPopover();
        } catch {
          // Ignore when detached or unsupported.
        }
      }
    }
    return () => {
      for (const layer of layers) {
        if (layer && typeof layer.hidePopover === 'function') {
          try {
            if (layer.matches(':popover-open')) layer.hidePopover();
          } catch {
            // Ignore when detached or unsupported.
          }
        }
      }
    };
  }, [active, Boolean(rect)]);

  if (!active) return null;

  const calloutTop = rect
    ? Math.min(window.innerHeight - 176, Math.max(12, rect.top + rect.height + 10))
    : 20;
  const calloutLeft = rect
    ? Math.min(window.innerWidth - 332, Math.max(12, rect.left))
    : Math.max(12, window.innerWidth - 340);

  return (
    <>
      {rect ? (
        <div
          ref={ringRef}
          popover="manual"
          className="copilot-spotlight-ring"
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
          aria-hidden="true"
          data-testid="copilot-spotlight-ring"
        />
      ) : null}
      <aside
        ref={calloutRef}
        popover="manual"
        className="copilot-callout"
        style={{ top: calloutTop, left: calloutLeft }}
        role="status"
        aria-live="polite"
        data-testid="copilot-callout"
      >
        <div style={{ fontWeight: 600 }}>{active.label}</div>
        {active.note ? <div>{active.note}</div> : null}
        {!rect ? <div className="faint">Control not visible on this screen yet.</div> : null}
        <div className="copilot-composer-row">
          {walkthrough ? (
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn quiet" onClick={() => stepWalkthrough(-1)}>Back</button>
              <button type="button" className="btn" onClick={() => stepWalkthrough(1)}>
                {walkthrough.index + 1 >= walkthrough.steps.length ? 'Finish' : 'Next'}
              </button>
            </div>
          ) : <span />}
          <button
            type="button"
            className="btn quiet"
            onClick={() => (walkthrough ? clearWalkthrough() : setSpotlight(null))}
          >
            Dismiss
          </button>
        </div>
      </aside>
    </>
  );
}
