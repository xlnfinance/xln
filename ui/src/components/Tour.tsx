import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useApp } from '../runtime/store';
import { getAdapter } from '../runtime/adapter';
import { useWallet, type WalletView } from '../runtime/views';
import { FIRST_STEPS } from '../tour/first-steps';
import { MORE_LESSONS, TOUR_STEPS, type TourContext, type TourStep } from '../tour/steps';
import { pruneTourPayments, useTourObservations } from '../tour/observations';
import { leaveTourStep, openTourStep, setTourActive, toggleTourCollapsed, useTour, useTourProgress } from '../tour/progress';
import { useTradeCompletion } from '../tour/use-trade';
import { tourBaseline, type TourBaseline } from '../tour/outcomes';
import { useCreditOfficerStatus } from '../tour/use-credit-officer';
import { TourMascot } from './TourMascot';

const nodeFor = (id: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)].find(node => node.getClientRects().length > 0);
const dom: TourContext['dom'] = {
  has: id => Boolean(nodeFor(id)),
  value: id => (nodeFor(id) as HTMLInputElement | undefined)?.value ?? '',
  text: id => nodeFor(id)?.textContent ?? '',
};

/** Guidance stays in page flow: it never covers controls, moves focus, or signs on the user's behalf. */
export function Tour() {
  return useTour(s => s.active) ? <ActiveTour /> : null;
}

/** Everything a step may look at, read again every 200 ms because forms and receipts live outside React's view of the guide. */
function useTourContext(step: TourStep, wallet: WalletView, stepsDone: number): { ctx: TourContext; alerts: string[] } {
  const { pathname } = useLocation();
  const [, tick] = useState(0);
  const trade = useTradeCompletion(step.id === 'trade', wallet.entityId);
  const observations = useTourObservations();
  const officer = useCreditOfficerStatus(true);
  const openingHub = useApp(s => s.openingFirstHub.includes(wallet.entityId));
  const start = useRef<TourBaseline | null>(null);
  start.current = tourBaseline(start.current, step.id, wallet);
  const before = start.current?.step === step.id ? start.current.wallet : undefined;
  useEffect(() => {
    const timer = window.setInterval(() => tick(value => value + 1), 200);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (before) pruneTourPayments(before.frameHeight);
  }, [before]);
  const ctx = {
    wallet, openingHub, before, pathname, dom, stepsDone,
    runtimeId: getAdapter()?.runtimeId ?? '',
    tradePlaced: trade.placed,
    tradeFilled: trade.filled,
    creditOfficerUnavailable: officer.creditOfficerUnavailable,
    ...observations,
  };
  const alerts = [
    trade.error ? `Could not verify the swap: ${trade.error}` : '',
    officer.error && ['borrow', 'repay'].includes(step.id) ? `Could not check the credit officer: ${officer.error}` : '',
  ].filter(Boolean);
  return { ctx, alerts };
}

function useHighlight(target: string): void {
  useEffect(() => {
    const node = target ? nodeFor(target) : undefined;
    node?.classList.add('tutorial-target');
    return () => node?.classList.remove('tutorial-target');
  });
}

function ActiveTour() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const progress = useTourProgress();
  const collapsed = useTour(s => s.collapsed);
  const card = useRef<HTMLElement>(null);
  const step = useMemo(() => TOUR_STEPS.find(entry => entry.id === progress.step) ?? FIRST_STEPS[0], [progress.step]);
  const { ctx, alerts } = useTourContext(step, wallet, progress.done.length);
  const { target, text, waiting } = step.guide(ctx);
  const skipReason = step.skipReason?.(ctx) ?? '';
  const route = step.route?.(ctx);
  const completed = step.done?.(ctx) ?? false;
  const position = FIRST_STEPS.indexOf(step);
  const finish = step.id === 'finish';
  const previous = TOUR_STEPS[TOUR_STEPS.indexOf(step) - 1];

  useEffect(() => {
    if (completed) leaveTourStep(step.id, true);
  }, [completed, step]);
  useEffect(() => {
    if (route) navigate(route);
  }, [step, route, wallet.entityId]);
  // Only a new screen brings the card into view: scrolling when a step completes would move what the person is about to press.
  // Braces matter: new browsers return a promise here, which React would take for a cleanup.
  useEffect(() => { card.current?.scrollIntoView({ block: 'nearest' }); }, [pathname]);
  useHighlight(target);

  return (
    <section ref={card} className="tour tour-inline" data-testid="tour" data-step={step.id} data-target={target} aria-label="Wallet tutorial">
      <div className={`tour-card${collapsed ? ' collapsed' : ''}`}>
        <div className="tour-head">
          <TourMascot mood={finish ? 'celebrate' : skipReason ? 'caution' : 'watching'} />
          <h3 className="tour-title">{step.title}</h3>
          <span className="tour-kicker">
            {finish ? `${progress.done.length} of ${FIRST_STEPS.length} done` : position < 0 ? 'Lesson' : `${position + 1} of ${FIRST_STEPS.length}`}
          </span>
          <button type="button" className="tour-skip-btn" aria-expanded={!collapsed} data-testid="tour-collapse" onClick={toggleTourCollapsed}>
            {collapsed ? 'Show' : 'Hide'}
          </button>
          <button type="button" className="tour-skip-btn" aria-label="Close tutorial" data-testid="tour-exit" onClick={() => setTourActive(false)}>×</button>
        </div>
        {collapsed ? null : <>
          <div className="tour-text">
            <p className="tour-body" data-testid="tour-hint">
              {text}
              {skipReason && <span className="note" data-testid="tour-skip-reason"> {skipReason}</span>}
              {['company', 'move', 'withdraw'].includes(step.id) && <>
                {' '}
                <Link to={pathname === '/assets' ? (route ?? '/ownership') : '/assets'} data-testid="tour-company-gas">
                  {pathname === '/assets' ? 'Back to the exercise →' : 'Get test money for this →'}
                </Link>
              </>}
            </p>
            {alerts.map(alert => <p key={alert} className="tour-alert" role="alert">{alert}</p>)}
            <LessonNotes step={step} />
          </div>
          <div className="tour-bottom">
            <span className="tour-status" data-testid="tour-waiting" aria-live="polite">{waiting}</span>
            <StepPicker current={step.id} done={progress.done} />
            <div className="tour-actions">
              {previous && !finish ? (
                <button type="button" className="btn quiet sm" aria-label="Previous step" title="Previous step"
                  onClick={() => openTourStep(previous.id)}>←</button>
              ) : null}
              {finish
                ? <button type="button" className="btn primary sm" data-testid="tour-next" onClick={() => setTourActive(false)}>Close</button>
                : <button type="button" className="btn quiet sm" data-testid="tour-advance" onClick={() => leaveTourStep(step.id, false)}>{step.done ? 'Skip' : 'Next'}</button>}
            </div>
          </div>
        </>}
      </div>
    </section>
  );
}

function LessonNotes({ step }: { step: TourStep }) {
  if (!step.value) return null;
  return (
    <>
      <p className="tour-value" data-testid="tour-value">{step.value}</p>
      <details className="tour-example" key={step.id}>
        <summary>How this works</summary>
        <p className="note" data-testid="tour-prerequisite"><strong>Before you start: </strong>{step.prerequisite}</p>
        <p>{step.example}</p>
        <p className="note" data-testid="tour-result"><strong>Check the result: </strong>{step.outcome}</p>
      </details>
    </>
  );
}

function StepPicker({ current, done }: { current: string; done: string[] }) {
  return (
    <label className="tour-chapters">
      <select aria-label="Tutorial step" data-testid="tour-chapter" value={current} onChange={event => openTourStep(event.target.value)}>
        <optgroup label="First steps">
          {FIRST_STEPS.map((entry, index) => <option key={entry.id} value={entry.id}>{done.includes(entry.id) ? '✓' : `${index + 1}.`} {entry.title}</option>)}
          <option value="finish">Summary</option>
        </optgroup>
        <optgroup label="More lessons">
          {MORE_LESSONS.map(entry => <option key={entry.id} value={entry.id}>{entry.title}</option>)}
        </optgroup>
      </select>
    </label>
  );
}
