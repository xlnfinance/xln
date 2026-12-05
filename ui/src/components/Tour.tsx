import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useApp } from '../runtime/store';
import { getAdapter } from '../runtime/adapter';
import { useWallet } from '../runtime/views';
import { TOUR_STEPS, type TourContext } from '../tour/steps';
import { pruneTourPayments, useTourObservations } from '../tour/observations';
import { useReceipts } from '../runtime/financial/receipt-state';
import { useTradeCompletion } from '../tour/use-trade';
import { tourBaseline, type TourBaseline } from '../tour/outcomes';
import { useCreditOfficerStatus } from '../tour/use-credit-officer';
import { tourMascotState, tourProgressDots } from '../tour/mascot';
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
  const active = useApp(s => s.tour.active);
  return active ? <ActiveTour /> : null;
}

function ActiveTour() {
  const navigate = useNavigate();
  const tour = useApp(s => s.tour);
  const setTour = useApp(s => s.setTour);
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const { pathname } = useLocation();
  const [tick, setTick] = useState(0);
  const [completed, setCompleted] = useState<{ from: string; atIndex: number; atPath: string } | null>(null);
  const guide = useRef<HTMLElement>(null);
  const index = Math.max(0, Math.min(tour.index, TOUR_STEPS.length - 1));
  const step = TOUR_STEPS[index];
  const trade = useTradeCompletion(step?.id === 'trade', wallet.entityId);
  const observations = useTourObservations();
  const openedReceipt = useReceipts(s => s.opened);
  const runtimeId = getAdapter()?.runtimeId ?? '';
  const { creditOfficerUnavailable, error: creditOfficerError } = useCreditOfficerStatus(true);
  const start = useRef<TourBaseline | null>(null);
  start.current = tourBaseline(start.current, step?.id ?? '', wallet);
  const before = start.current?.step === step?.id ? start.current?.wallet : undefined;
  const ctx = useMemo(
    () => ({
      wallet,
      before,
      runtimeId,
      pathname,
      tradeFilled: trade.filled,
      dom,
      creditOfficerUnavailable,
      ...observations,
      openedReceipt,
    }),
    [wallet, before, runtimeId, pathname, trade.filled, creditOfficerUnavailable, observations, openedReceipt],
  );
  const target = step?.target(ctx) ?? '';
  const route = step?.route?.(ctx);

  useEffect(() => {
    if (step && before) pruneTourPayments(before.frameHeight);
  }, [step, before]);

  useEffect(() => {
    if (!step?.done?.(ctx)) return;
    setCompleted({ from: step.id, atIndex: index + 1, atPath: pathname });
    setTour({ index: index + 1 });
  }, [step, ctx, index, pathname, setTour, tick]);

  useEffect(() => {
    if (!step) return;
    const timer = window.setInterval(() => setTick(value => value + 1), 200);
    return () => clearInterval(timer);
  }, [step]);

  useEffect(() => {
    if (route) navigate(route);
  }, [step, route, wallet.entityId]);

  useEffect(() => {
    // Reveal guidance after navigation/replay, without interrupting typing or guide ticks.
    if (step) guide.current?.scrollIntoView({ block: 'center' });
  }, [step, pathname]);

  useEffect(() => {
    if (!target) return;
    const node = nodeFor(target);
    node?.classList.add('tutorial-target');
    return () => node?.classList.remove('tutorial-target');
  }, [target, pathname, tick]);

  if (!step) return null;
  const finish = step.id === 'finish';
  const completedFrom =
    completed && completed.atIndex === index && completed.atPath === pathname ? completed.from : null;
  const mascot = tourMascotState(step, ctx, completedFrom);
  const dots = tourProgressDots(index, TOUR_STEPS.length);
  const skipReason = step.skipReason?.(ctx) ?? '';
  const jumpTo = (nextIndex: number) => {
    setCompleted(null);
    setTour({ index: nextIndex });
  };

  return (
    <section
      ref={guide}
      className="tour tour-inline"
      data-testid="tour"
      data-step={step.id}
      data-target={target}
      data-exercise={step.done ? 'committed' : 'reading'}
      aria-label="Wallet tutorial"
    >
      <TourMascot mood={mascot.mood} bubble={mascot.bubble} />
      <div className="tour-card anchored">
        <div className="tour-head">
          <div className="tour-title-row">
            <h3 className="tour-title">{step.title}</h3>
            <span className="tour-kicker">
              {finish ? 'Complete' : `${Math.min(index + 1, TOUR_STEPS.length - 1)} / ${TOUR_STEPS.length - 1}`}
            </span>
          </div>
          {!finish ? (
            <button
              type="button"
              className="tour-skip-btn"
              aria-label="Pause tutorial"
              data-testid="tour-exit"
              onClick={() => setTour({ active: false })}
            >
              skip tour
            </button>
          ) : null}
        </div>

        <div className="tour-quote">
          <p className="tour-body" data-testid="tour-hint">
            {step.instruction(ctx)}
            {skipReason && (
              <span className="note" data-testid="tour-skip-reason">
                {' '}
                {skipReason}
              </span>
            )}
            {['company', 'move', 'withdraw'].includes(step.id) && (
              <>
                {' '}
                <Link to={pathname === '/assets' ? (route ?? '/ownership') : '/assets'} data-testid="tour-company-gas">
                  {pathname === '/assets' ? 'Return to exercise →' : 'Get test gas / reserve →'}
                </Link>
              </>
            )}
          </p>
        </div>

        {step.value && (
          <p className="tour-value" data-testid="tour-value">
            {step.value}
          </p>
        )}

        {trade.error && <p className="tour-alert" role="alert">Could not verify the swap: {trade.error}</p>}
        {creditOfficerError && ['borrow', 'repay'].includes(step.id) && (
          <p className="tour-alert" role="alert">Could not check the credit officer: {creditOfficerError}</p>
        )}

        <details className="tour-example" key={step.id}>
          <summary>How this works</summary>
          {step.prerequisite && (
            <p className="note" data-testid="tour-prerequisite">
              <strong>Before you start: </strong>
              {step.prerequisite}
            </p>
          )}
          {step.example && <p>{step.example}</p>}
          {step.outcome && (
            <p className="note" data-testid="tour-result">
              <strong>Check the result: </strong>
              {step.outcome}
            </p>
          )}
          <p className="note">Changing chapters explores the guide; it does not complete a transaction.</p>
        </details>

        <div className="tour-bottom">
          <div className="tour-bottom-left">
            <div className="tour-dots" aria-hidden="true">
              {Array.from({ length: dots.count }, (_, dotIndex) => (
                <span
                  key={dotIndex}
                  className={
                    dotIndex === dots.active
                      ? 'tour-dot active'
                      : dotIndex < dots.active
                        ? 'tour-dot done'
                        : 'tour-dot'
                  }
                />
              ))}
            </div>
            <label className="tour-chapters">
              <select
                aria-label="Tutorial chapter"
                data-testid="tour-chapter"
                value={step.id}
                onChange={event => jumpTo(TOUR_STEPS.findIndex(chapter => chapter.id === event.target.value))}
              >
                {TOUR_STEPS.map((chapter, i) => (
                  <option key={chapter.id} value={chapter.id}>
                    {chapter.id === 'finish' ? 'Finish' : `${i + 1}.`} {chapter.title}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="tour-bottom-right">
            <span className={`tour-status is-${mascot.status}`} aria-live="polite">
              <span className="tour-status-dot" aria-hidden="true" />
              {mascot.statusLabel}
            </span>
            {!finish ? (
              <div className="tour-actions">
                <button
                  type="button"
                  className="btn quiet sm"
                  aria-label="Previous chapter"
                  title="Previous chapter"
                  disabled={index === 0}
                  onClick={() => jumpTo(index - 1)}
                >
                  ←
                </button>
                <button
                  type="button"
                  className="btn quiet sm"
                  data-testid="tour-advance"
                  onClick={() => jumpTo(index + 1)}
                >
                  {step.done ? 'Skip exercise' : 'Next chapter'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn primary sm"
                data-testid="tour-next"
                onClick={() => setTour({ active: false, index: 0, completed: true })}
              >
                Finish
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
