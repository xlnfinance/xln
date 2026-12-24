import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { towerWithState } from '../runtime/backup-records';
import { readRecovery } from '../runtime/recovery';
import { useApp, type VaultMeta } from '../runtime/store';
import { useWallet, type WalletView } from '../runtime/views';
import { placeBeside, placeBubble, type Box } from '../tour/place';
import {
  activeTutorial, chooseTutorial, FINISH, keepTourNote, leaveTourStep, markTourStep, openTourStep, placeIn, setTourActive, setTourCollapsed, useAwayVault, useTour, useTourProgress,
  type Place,
} from '../tour/progress';
import type { Guidance, TourContext, TourStep, Tutorial } from '../tour/step';
import { selectorOf } from '../tour/target';
import { TUTORIALS } from '../tour/tutorials';
import { noteOf, type WalletNote } from '../tour/wallet-note';
import { useTourEvents } from '../tour/use-events';
import { Icon } from './Icons';
import { Picker } from './Picker';

const TICK_MS = 200;

/** While a sheet is open, the browser accepts input only inside it. */
const topSheet = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('dialog[open]')].at(-1) ?? null;
const nodeFor = (id: string): HTMLElement | null =>
  [...(topSheet() ?? document).querySelectorAll<HTMLElement>(selectorOf(id))].find(node => node.getClientRects().length > 0) ?? null;
const dom: TourContext['dom'] = {
  has: id => nodeFor(id) !== null,
  value: id => (nodeFor(id) as HTMLInputElement | null)?.value ?? '',
  text: id => nodeFor(id)?.textContent?.trim() ?? '',
  expanded: id => nodeFor(id)?.querySelector('[aria-expanded="true"]') != null,
  pressed: id => nodeFor(id)?.getAttribute('aria-pressed') === 'true',
  ready: id => nodeFor(id)?.matches(':enabled') ?? false,
};

/** Points at the next control and waits. It never presses, fills in or signs anything for the person. */
export function Tour() {
  const progress = useTourProgress();
  const collapsed = useTour(s => s.collapsed);
  const wallet = useWallet(useApp(s => s.activeEntityId));
  if (!progress.active) return null;
  const tutorial = activeTutorial(progress);
  if (!tutorial) return <Choice places={progress.places} />;
  const place = placeIn(progress, tutorial);
  const step = tutorial.steps.find(entry => entry.id === place.step);
  if (!step) return <Finished tutorial={tutorial} place={place} />;
  return <Step key={step.id} tutorial={tutorial} step={step} place={place} note={progress.note} wallet={wallet} collapsed={collapsed} />;
}

/** The entrance has no wallet to teach, except the one that the person has just forgotten to bring it back. */
export function EntranceTour() {
  return useAwayVault() ? <Tour /> : null;
}

function Step({ tutorial, step, place, note, wallet, collapsed }: { tutorial: Tutorial; step: TourStep; place: Place; note: WalletNote | undefined; wallet: WalletView; collapsed: boolean }) {
  const { pathname } = useLocation();
  const [, tick] = useState(0);
  const height = useApp(s => s.height);
  const openingHub = useApp(s => s.openingFirstHub.includes(wallet.entityId));
  const gas = useApp(s => s.externalWallet?.native ?? null);
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const { mark } = place;
  // Forms and sheets live outside React's view of the tutorial.
  useEffect(() => {
    const timer = setInterval(() => tick(count => count + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const loaded = Boolean(wallet.frame) && !wallet.loading;
  useEffect(() => {
    if (loaded && !mark) markTourStep(tutorial, { height, value: String(step.measure?.(wallet) ?? 0n) });
  }, [loaded, mark, tutorial, step, wallet, height]);
  const { events, error } = useTourEvents(wallet.entityId, step.id, mark?.height ?? null);
  const ctx: TourContext = { wallet, pathname, openingHub, events, before: BigInt(mark?.value ?? 0), gas, dom, note, passed: id => place.done.includes(id), vault: vault ? backupOf(vault, height) : null };
  const completed = (loaded || !vault) && mark !== undefined && (step.done?.(ctx) ?? false);
  useEffect(() => {
    if (completed) leaveTourStep(tutorial, step.id, true, step.result?.(ctx) ?? '');
  });

  const hurdle = step.hurdle?.(ctx) ?? '';
  useEffect(() => {
    if (step.keepsNote && loaded && vault && !hurdle && ctx.vault?.safeAt) keepTourNote(noteOf(wallet, vault, ctx.vault.safeAt));
  });
  const guidance: Guidance = hurdle ? { target: '', text: hurdle, waiting: 'This step cannot be done now' } : reachable(step.guide(ctx));
  const at = tutorial.steps.indexOf(step);
  const back = tutorial.steps[at - 1];
  if (collapsed) return <Collapsed title={step.title} />;
  return (
    <Overlay target={guidance.target} label={`${tutorial.title} tutorial`} step={step.id}
      act={!guidance.waiting ? 'read' : guidance.look || !guidance.target ? 'wait' : 'press'}>
      <Head title={step.title} kicker={`${step.chapter} · ${at + 1} of ${tutorial.steps.length}`} />
      <div className="tour-words" aria-live="polite">
        {place.result ? <p className="tour-result" data-testid="tour-result"><Icon name="check" size={16} strokeWidth={2.4} />{place.result}</p> : null}
        <p data-testid="tour-text">{guidance.text}</p>
        {error ? <p className="note" role="alert">The wallet could not read its records: {error}</p> : null}
      </div>
      <details className="tour-more">
        <summary data-testid="tour-more">More</summary>
        <p data-testid="tour-more-text">{step.more(ctx)}</p>
      </details>
      {guidance.waiting ? <p className="tour-waiting" data-testid="tour-waiting"><i aria-hidden="true" />{guidance.waiting}</p> : null}
      <div className="tour-actions">
        <StepPicker tutorial={tutorial} current={step.id} done={place.done} />
        {back ? <button type="button" className="btn quiet sm" data-testid="tour-back" onClick={() => openTourStep(tutorial, back.id)}>Back</button> : null}
        {guidance.waiting
          ? <button type="button" className="btn quiet sm" data-testid="tour-skip" onClick={() => leaveTourStep(tutorial, step.id, false)}>Skip</button>
          : <button type="button" className="btn primary sm" data-testid="tour-next" onClick={() => leaveTourStep(tutorial, step.id, true)}>{guidance.confirm ?? 'Next'}</button>}
      </div>
      {guidance.target ? <button type="button" className="tour-jump" onClick={() => focusControl(guidance.target)}>Go to the highlighted control</button> : null}
    </Overlay>
  );
}

function backupOf(vault: VaultMeta, height: number): NonNullable<TourContext['vault']> {
  const { mode, towers } = readRecovery(vault.id);
  return { kind: vault.kind, towers: towers.length, backsUp: mode === 'tower', safeAt: towerWithState(vault.id, height) };
}

/** A sheet that belongs to another step covers the control: the way there is to close it. */
function reachable(guidance: Guidance): Guidance {
  return guidance.target && !nodeFor(guidance.target) && topSheet()
    ? { ...guidance, target: 'sheet-close', text: 'Close this window to go on.' }
    : guidance;
}

const FOCUSABLE = 'button, a[href], input, select, textarea, summary, [tabindex]';
function focusControl(id: string): void {
  const node = nodeFor(id);
  (node?.matches(FOCUSABLE) ? node : node?.querySelector<HTMLElement>(FOCUSABLE))?.focus();
}

function Head({ title, kicker }: { title: string; kicker: string }) {
  return (
    <div className="tour-head">
      <div><span className="tour-kicker">{kicker}</span><h2>{title}</h2></div>
      <button type="button" className="icon-btn" aria-label="Make the tutorial small" title="Make small" data-testid="tour-collapse" onClick={() => setTourCollapsed(true)}><Icon name="chevronDown" size={16} /></button>
      <button type="button" className="icon-btn" aria-label="Continue later" title="Continue later" data-testid="tour-later" onClick={() => setTourActive(false)}><Icon name="close" size={16} /></button>
    </div>
  );
}

function Collapsed({ title }: { title: string }) {
  return (
    <Overlay target="" label="Tutorial" step="collapsed" small>
      <button type="button" className="btn sm" data-testid="tour-expand" onClick={() => setTourCollapsed(false)}><Icon name="book" size={16} />{title}</button>
    </Overlay>
  );
}

function StepPicker({ tutorial, current, done }: { tutorial: Tutorial; current: string; done: string[] }) {
  return (
    <Picker compact label="Step of the tutorial" testId="tour-steps" value={current} onChange={step => openTourStep(tutorial, step)}
      face="Steps"
      choices={tutorial.steps.map((entry, index) => ({ id: entry.id, mark: null, name: `${index + 1}. ${entry.title}`, note: entry.chapter, fact: done.includes(entry.id) ? 'Done' : undefined }))}
      foot={close => <button type="button" className="btn quiet sm" data-testid="tour-other" onClick={() => { close(); chooseTutorial(null); }}>Choose another tutorial</button>} />
  );
}

function Choice({ places }: { places: Partial<Record<Tutorial['id'], Place>> }) {
  return (
    <Overlay target="" label="Tutorials" step="choose">
      <Head title="Learn xln by doing" kicker="Tutorial" />
      <div className="tour-words"><p>You press the real buttons with test money. The tutorial shows where, and waits for you.</p></div>
      {TUTORIALS.map(tutorial => {
        const done = places[tutorial.id]?.done.length ?? 0;
        return (
          <button key={tutorial.id} type="button" className="tour-choice" data-testid={`tour-start-${tutorial.id}`} onClick={() => chooseTutorial(tutorial.id)}>
            <b>{tutorial.title}</b><span>{tutorial.note}</span>
            <span className="tour-kicker">{done > 0 ? `${done} of ${tutorial.steps.length} done` : `${tutorial.steps.length} steps`}</span>
          </button>
        );
      })}
    </Overlay>
  );
}

function Finished({ tutorial, place }: { tutorial: Tutorial; place: Place }) {
  const left = tutorial.steps.filter(step => !place.done.includes(step.id));
  return (
    <Overlay target="" label={`${tutorial.title} tutorial`} step={FINISH}>
      <Head title={left.length === 0 ? 'You did it all' : 'You reached the end'} kicker={`${place.done.length} of ${tutorial.steps.length} done`} />
      <div className="tour-words" aria-live="polite">
        {place.result ? <p className="tour-result" data-testid="tour-result"><Icon name="check" size={16} strokeWidth={2.4} />{place.result}</p> : null}
        <p data-testid="tour-text">{left.length === 0 ? 'Everything you did here works the same way with real money.' : `Skipped: ${left.map(step => step.title).join(', ')}. You can do them at any time.`}</p>
      </div>
      <div className="tour-actions">
        <StepPicker tutorial={tutorial} current={FINISH} done={place.done} />
        <button type="button" className="btn primary sm" data-testid="tour-close" onClick={() => setTourActive(false)}>Close</button>
      </div>
    </Overlay>
  );
}

/** Popovers stand in the top layer of the browser, above every card and bar. Inside an open sheet they must belong to it. */
function Overlay({ target, label, step, act, small = false, children }: { target: string; label: string; step: string; act?: 'press' | 'wait' | 'read'; small?: boolean; children: ReactNode }) {
  const bubble = useRef<HTMLElement>(null);
  const light = useRef<HTMLDivElement>(null);
  const host = topSheet() ?? document.body;
  useLayoutEffect(() => {
    light.current?.showPopover();
    bubble.current?.showPopover();
  }, [host]);
  useFollow(target, bubble, light);
  return createPortal(
    <>
      <div ref={light} popover="manual" className="tour-light" aria-hidden="true" data-testid="tour-light" />
      <section ref={bubble} popover="manual" className={`tour${small ? ' small' : ''}`} aria-label={label} data-testid="tour" data-step={step} data-target={target} data-act={act}>{children}</section>
    </>, host);
}

/** Keeps the light on the control and the bubble beside it while the page scrolls, loads and changes. */
function useFollow(target: string, bubble: RefObject<HTMLElement | null>, light: RefObject<HTMLDivElement | null>): void {
  const shown = useRef<HTMLElement | null>(null);
  const follow = useCallback(() => {
    const box = bubble.current;
    const spot = light.current;
    if (!box || !spot) return;
    const node = target ? nodeFor(target) : null;
    if (node && node !== shown.current && !inView(node)) node.scrollIntoView({ block: 'center', behavior: 'instant' });
    shown.current = node;
    const at: Box | null = node?.getBoundingClientRect() ?? null;
    // Beside a form or a sheet the person sees the list under the field and every figure of the form.
    const form = node?.closest('dialog') ?? (node?.matches('input, textarea, .picker-menu, .picker-menu *') ? node.closest('.card, .stack, form') : null);
    const around = form?.getBoundingClientRect();
    const seen = window.visualViewport;
    const view = { left: seen?.offsetLeft ?? 0, top: seen?.offsetTop ?? 0, width: seen?.width ?? innerWidth, height: seen?.height ?? innerHeight };
    // Its own scrolling part is as high as its words, so the limit of the last moment does not count here.
    const size = { width: box.offsetWidth, height: box.scrollHeight + 2 };
    const placed = (around && placeBeside(around, size, view)) || placeBubble(at, size, view);
    write(box, { left: placed.left, top: placed.top, 'max-height': placed.maxHeight });
    write(spot, at ? { left: at.left - 6, top: at.top - 6, width: at.width + 12, height: at.height + 12 } : { width: 0 });
    spot.hidden = !at;
  }, [target, bubble, light]);
  useLayoutEffect(() => {
    let frame = 0;
    const loop = (): void => { follow(); frame = requestAnimationFrame(loop); };
    loop();
    return () => cancelAnimationFrame(frame);
  }, [follow]);
}

const inView = (node: HTMLElement): boolean => {
  const { top, bottom } = node.getBoundingClientRect();
  return top >= 60 && bottom <= innerHeight - 90;
};
/** Only a change is written, so a resting page costs no layout. */
function write(node: HTMLElement, pixels: Record<string, number>): void {
  for (const [name, value] of Object.entries(pixels)) {
    const text = `${Math.round(value)}px`;
    if (node.style.getPropertyValue(name) !== text) node.style.setProperty(name, text);
  }
}
