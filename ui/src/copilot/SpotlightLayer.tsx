import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { selectorOf } from '../tour/target';
import { useCopilotStore } from './store';

type Rect = Readonly<{ top: number; left: number; width: number; height: number }>;

const resolveGuideTarget = (id: string): HTMLElement | null => {
  const scope = document.querySelector<HTMLElement>('dialog[open]') ?? document;
  const explicit = scope.querySelector<HTMLElement>(`[data-guide-target=${JSON.stringify(id)}]`);
  if (explicit && (typeof explicit.checkVisibility !== 'function' || explicit.checkVisibility())) {
    return explicit;
  }
  const fallback = scope.querySelectorAll<HTMLElement>(selectorOf(id));
  for (const node of fallback) {
    if (typeof node.checkVisibility !== 'function' || node.checkVisibility()) return node;
  }
  return null;
};

/**
 * Non-intrusive DOM spotlighting layer driven strictly by explicit Copilot
 * actions. Never synthesizes clicks, never mutates inputs, never submits forms.
 */
export function SpotlightLayer() {
  const active = useCopilotStore(s => s.activeSpotlight);
  const walkthrough = useCopilotStore(s => s.activeWalkthrough);
  const setSpotlight = useCopilotStore(s => s.setSpotlight);
  const stepWalkthrough = useCopilotStore(s => s.stepWalkthrough);
  const clearWalkthrough = useCopilotStore(s => s.clearWalkthrough);
  const location = useLocation();
  const navigate = useNavigate();
  const [rect, setRect] = useState<Rect | null>(null);

  useEffect(() => {
    if (!active?.route) return;
    if (location.pathname !== active.route) {
      navigate(active.route);
    }
  }, [active?.route, location.pathname, navigate]);

  useEffect(() => {
    if (!active) {
      setRect(null);
      return;
    }
    let raf = 0;
    let scrolled = false;
    const measure = (): void => {
      const node = resolveGuideTarget(active.target);
      if (node) {
        if (!scrolled) {
          scrolled = true;
          node.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        }
        const box = node.getBoundingClientRect();
        setRect({ top: box.top - 4, left: box.left - 4, width: box.width + 8, height: box.height + 8 });
      } else {
        setRect(null);
      }
      raf = window.requestAnimationFrame(measure);
    };
    raf = window.requestAnimationFrame(measure);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        clearWalkthrough();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
    };
  }, [active, clearWalkthrough]);

  if (!active) return null;

  const calloutTop = rect
    ? Math.min(window.innerHeight - 160, Math.max(12, rect.top + rect.height + 10))
    : 20;
  const calloutLeft = rect
    ? Math.min(window.innerWidth - 332, Math.max(12, rect.left))
    : Math.max(12, window.innerWidth - 340);

  return (
    <>
      {rect ? (
        <div
          className="copilot-spotlight-ring"
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
          aria-hidden="true"
          data-testid="copilot-spotlight-ring"
        />
      ) : null}
      <aside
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
              <button type="button" className="btn sm ghost" onClick={() => stepWalkthrough(-1)}>Back</button>
              <button type="button" className="btn sm" onClick={() => stepWalkthrough(1)}>
                {walkthrough.index + 1 >= walkthrough.steps.length ? 'Finish' : 'Next'}
              </button>
            </div>
          ) : <span />}
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => (walkthrough ? clearWalkthrough() : setSpotlight(null))}
          >
            Dismiss
          </button>
        </div>
      </aside>
    </>
  );
}
