import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { hasBackupFile, towerWithState } from '../runtime/backup-records';
import { readRecovery } from '../runtime/recovery';
import { useApp, type VaultMeta } from '../runtime/store';
import { useWallet, type WalletView } from '../runtime/views';
import { placeBubble, placeDesktopBubble, roomAt, type Box, type Placed } from '../tour/place';
import {
  activeTutorial, chooseTutorial, FINISH, forgetKept, keepTourNote, leaveTourStep, markTourStep, openTourStep, placeIn, setTourActive, useAwayVault, useTour, useTourProgress,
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
const SETTLE_MS = 800;
const KEPT_MS = 6_000;
/** The wallet turns into its phone layout here, see app.css. */
const PHONE_WIDTH = 840;
const BUBBLE_WIDTH = 372;

/** While a sheet is open, the browser accepts input only inside it. */
const topSheet = (): HTMLElement | null => [...document.querySelectorAll<HTMLElement>('dialog[open]')].at(-1) ?? null;
// A closed section keeps the boxes of its fields, so only the browser knows whether a person can see them.
const nodeFor = (id: string): HTMLElement | null =>
  [...(topSheet() ?? document).querySelectorAll<HTMLElement>(selectorOf(id))].find(node => node.checkVisibility()) ?? null;
const dom: TourContext['dom'] = {
  has: id => nodeFor(id) !== null,
  // A list names its choice in its own attribute.
  value: id => { const node = nodeFor(id); return (node as HTMLInputElement | null)?.value || node?.dataset['value'] || ''; },
  text: id => nodeFor(id)?.textContent?.trim() ?? '',
  expanded: id => nodeFor(id)?.querySelector('[aria-expanded="true"]') != null,
  pressed: id => nodeFor(id)?.matches('[aria-pressed="true"], [aria-selected="true"], .active') ?? false,
  ready: id => nodeFor(id)?.matches(':enabled') ?? false,
};

/** Points at the next control and waits. It never presses, fills in or signs anything for the person. */
export function Tour() {
  const progress = useTourProgress();
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const kept = useTour(s => s.kept);
  if (!progress.active) return kept ? <Kept key={kept} /> : null;
  const tutorial = activeTutorial(progress);
  if (!tutorial) return <Choice places={progress.places} />;
  const place = placeIn(progress, tutorial);
  const step = tutorial.steps.find(entry => entry.id === place.step);
  if (!step) return <Finished tutorial={tutorial} place={place} />;
  return <Step key={step.id} tutorial={tutorial} step={step} place={place} note={progress.note} wallet={wallet} />;
}

/** The entrance has no wallet to teach, except the one that the person has just forgotten to bring it back. */
export function EntranceTour() {
  return useAwayVault() ? <Tour /> : null;
}

/** Said once when the tutorial closes. It goes away by itself. */
function Kept() {
  const line = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => { line.current?.showPopover(); }, []);
  useEffect(() => {
    const timer = setTimeout(forgetKept, KEPT_MS);
    return () => clearTimeout(timer);
  }, []);
  return createPortal(<p ref={line} popover="manual" className="tour-kept" role="status" data-testid="tour-kept">Your place is kept. Continue tutorial in the menu opens the same step.</p>, document.body);
}

function Step({ tutorial, step, place, note, wallet }: { tutorial: Tutorial; step: TourStep; place: Place; note: WalletNote | undefined; wallet: WalletView }) {
  const { pathname } = useLocation();
  const [, tick] = useState(0);
  const height = useApp(s => s.height);
  const openingHub = useApp(s => s.openingFirstHub.includes(wallet.entityId));
  const gas = useApp(s => s.externalWallet?.native ?? null);
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const { mark } = place;
  // Forms and sheets live outside React's view of the tutorial.
  useEffect(() => {
    const again = (): void => tick(count => count + 1);
    const timer = setInterval(again, TICK_MS);
    // A list or a sheet that opens or closes changes the advice at once.
    document.addEventListener('toggle', again, { capture: true });
    return () => {
      clearInterval(timer);
      document.removeEventListener('toggle', again, { capture: true });
    };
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
  return (
    <Overlay target={guidance.target} label={`${tutorial.title} tutorial`} step={step.id}
      act={!guidance.waiting ? 'read' : guidance.look || !guidance.target ? 'wait' : 'press'}>
      <Bubble tutorial={tutorial} step={step} place={place} guidance={guidance} more={step.more(ctx)} error={error} />
    </Overlay>
  );
}

/** The words and every button of a step. It gets no wallet: its buttons only turn the pages of the tutorial. */
export function Bubble({ tutorial, step, place, guidance, more, error }: { tutorial: Tutorial; step: TourStep; place: Place; guidance: Guidance; more: string; error: string }) {
  const at = tutorial.steps.indexOf(step);
  const back = tutorial.steps[at - 1];
  return (
    <>
      <Head title={step.title} kicker={`${step.chapter} · ${at + 1} of ${tutorial.steps.length}`} />
      <div className="tour-scroll">
      <div className="tour-words" aria-live="polite">
        {place.result ? <p className="tour-result" data-testid="tour-result"><Icon name="check" size={16} strokeWidth={2.4} />{place.result}</p> : null}
        <p data-testid="tour-text">{guidance.text}</p>
        {error ? <p className="note" role="alert">The wallet could not read its records: {error}</p> : null}
      </div>
      <details className="tour-more">
        <summary data-testid="tour-more">More</summary>
        <p data-testid="tour-more-text">{more}</p>
      </details>
      {guidance.waiting ? <p className="tour-waiting" data-testid="tour-waiting"><i aria-hidden="true" />{guidance.waiting}</p> : null}
      </div>
      <div className="tour-actions">
        <StepPicker tutorial={tutorial} current={step.id} done={place.done} />
        {back ? <button type="button" className="btn quiet sm" data-testid="tour-back" onClick={() => openTourStep(tutorial, back.id)}>Back</button> : null}
        {guidance.waiting
          ? <button type="button" className="btn quiet sm" data-testid="tour-skip" onClick={() => leaveTourStep(tutorial, step.id, false)}>Skip</button>
          : <button type="button" className="btn primary sm" data-testid="tour-next" onClick={() => leaveTourStep(tutorial, step.id, true)}>Next</button>}
      </div>
    </>
  );
}

function backupOf(vault: VaultMeta, height: number): NonNullable<TourContext['vault']> {
  const { mode, towers } = readRecovery(vault.id);
  return { kind: vault.kind, towers: towers.length, backsUp: mode === 'tower', safeAt: towerWithState(vault.id, height), hasFile: hasBackupFile(vault.id) };
}

/** On a phone an open list covers the screen like a sheet does. The list of the tutorial itself and the list that the step asks for do not count. */
function listInTheWay(target: string): boolean {
  const close = nodeFor('picker-close');
  const list = close?.closest<HTMLElement>('[popover]');
  if (!list || list.closest('.tour')) return false;
  const node = target ? nodeFor(target) : null;
  return !list.contains(node) && (node as HTMLButtonElement | null)?.popoverTargetElement !== list;
}

/** A sheet or a list that belongs to another step covers the control: the way there is to close it. */
function reachable(guidance: Guidance): Guidance {
  if (listInTheWay(guidance.target)) return { target: 'picker-close', text: 'Close this list to go on.', waiting: guidance.waiting || 'Waiting for you to close the list' };
  return guidance.target && !nodeFor(guidance.target) && topSheet()
    ? { ...guidance, target: 'sheet-close', text: 'Close this window to go on.' }
    : guidance;
}

function Head({ title, kicker }: { title: string; kicker: string }) {
  return (
    <div className="tour-head">
      <div><span className="tour-kicker">{kicker}</span><h2>{title}</h2></div>
      <button type="button" className="icon-btn" aria-label="Close and continue later" title="Close and continue later" data-testid="tour-later" onClick={() => setTourActive(false)}><Icon name="close" size={16} /></button>
    </div>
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

export function Choice({ places }: { places: Partial<Record<Tutorial['id'], Place>> }) {
  return (
    <Overlay target="" label="Tutorials" step="choose">
      <Head title="Learn xln by doing" kicker="Tutorial" />
      <div className="tour-scroll">
      <div className="tour-words"><p>You use the real wallet with test money. The tutorial only says where to go and what to enter. It never presses, fills in or sends anything for you.</p></div>
      {TUTORIALS.map(tutorial => {
        const done = places[tutorial.id]?.done.length ?? 0;
        return (
          <button key={tutorial.id} type="button" className="tour-choice" data-testid={`tour-start-${tutorial.id}`} onClick={() => chooseTutorial(tutorial.id)}>
            <b>{tutorial.title}</b><span>{tutorial.note}</span>
            <span className="tour-kicker">{done > 0 ? `${done} of ${tutorial.steps.length} done` : `${tutorial.steps.length} steps`}</span>
          </button>
        );
      })}
      </div>
    </Overlay>
  );
}

export function Finished({ tutorial, place }: { tutorial: Tutorial; place: Place }) {
  const left = tutorial.steps.filter(step => !place.done.includes(step.id));
  return (
    <Overlay target="" label={`${tutorial.title} tutorial`} step={FINISH}>
      <Head title={left.length === 0 ? 'You did it all' : 'You reached the end'} kicker={`${place.done.length} of ${tutorial.steps.length} done`} />
      <div className="tour-words tour-scroll" aria-live="polite">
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
function Overlay({ target, label, step, act, children }: { target: string; label: string; step: string; act?: 'press' | 'wait' | 'read'; children: ReactNode }) {
  const bubble = useRef<HTMLElement>(null);
  const light = useRef<HTMLDivElement>(null);
  const host = topSheet() ?? document.body;
  useLayoutEffect(() => {
    light.current?.showPopover();
    bubble.current?.showPopover();
  }, [host]);
  useFollow(target, bubble, light, host);
  return createPortal(
    <>
      <div ref={light} popover="manual" className="tour-light" aria-hidden="true" data-testid="tour-light" />
      <section ref={bubble} popover="manual" className="tour" aria-label={label} data-testid="tour" data-step={step} data-target={target} data-act={act}>{children}</section>
    </>, host);
}

/** Keeps the light on the control and the bubble beside it while the page scrolls, loads and changes. */
function useFollow(target: string, bubble: RefObject<HTMLElement | null>, light: RefObject<HTMLDivElement | null>, host: Element): void {
  const shown = useRef<HTMLElement | null>(null);
  const since = useRef(0);
  const spotted = useRef<{ at: number; size: string; placed: Placed; free: boolean } | null>(null);
  const trailingTimer = useRef(0);
  const follow = useCallback(() => {
    const box = bubble.current;
    const spot = light.current;
    if (!box || !spot) return;
    const node = target ? nodeFor(target) : null;
    if (node !== shown.current) since.current = performance.now();
    const view = clearView();
    const phone = view.width <= PHONE_WIDTH;
    // Its words scroll between the title and the buttons, so what they hide now counts too.
    const words = box.querySelector<HTMLElement>('.tour-scroll');
    const size = { width: phone ? view.width - 16 : BUBBLE_WIDTH, height: box.offsetHeight + (words ? words.scrollHeight - words.clientHeight : 0) };
    // A page that still loads moves the control away once more. After that the person scrolls freely.
    if (node && performance.now() - since.current < SETTLE_MS) bringIntoView(node, size.height, view, phone);
    // An open list stands above everything that was shown before it, so the light and the words come up again.
    if (node && node !== shown.current && node.closest('.picker-panel')) for (const layer of [spot, box]) { layer.hidePopover(); layer.showPopover(); }
    const at: Box | null = node?.getBoundingClientRect() ?? null;
    const last = spotted.current;
    const known = `${Math.round(size.height)} ${view.width} ${view.height}`;
    const now = performance.now();
    // The search for a free spot reads the whole page, so a resting bubble keeps its spot for a moment,
    // and schedules one trailing pass after TICK_MS so the final scroll/mutation state always settles cleanly.
    const recompute = phone || !last || node !== shown.current || last.size !== known || now - last.at > TICK_MS;
    if (!recompute && last && trailingTimer.current === 0) {
      const remaining = Math.max(16, TICK_MS - (now - last.at) + 4);
      trailingTimer.current = window.setTimeout(() => {
        trailingTimer.current = 0;
        follow();
      }, remaining);
    }
    const nextSpot = recompute
      ? (() => {
        if (!phone) {
          const protectedBoxes = protectedBy();
          return { at: now, size: known, free: true, placed: placeDesktopBubble(at, protectedBoxes, node ? takenBy(node) : [], size, view, last?.free ? last.placed : null) };
        }
        return { at: now, size: known, free: false, placed: placeBubble(at, size, view) };
      })()
      : last;
    spotted.current = nextSpot;
    shown.current = node;
    const { placed } = nextSpot;
    write(box, { left: placed.left, top: placed.top, 'max-height': placed.maxHeight, width: size.width });
    // A tall card runs on under the bars of a phone, and the light must not make the bars look like a part of it.
    const bars = node?.closest('.tabbar, .ledger-mast') || !phone ? { top: -Infinity, bottom: Infinity } : { top: view.top, bottom: view.top + view.height };
    const top = at ? Math.max(at.top - 6, bars.top) : 0;
    const height = at ? Math.min(at.top + at.height + 6, bars.bottom) - top : 0;
    write(spot, at ? { left: at.left - 6, top, width: at.width + 12, height: Math.max(height, 0) } : { width: 0 });
    spot.hidden = height <= 0;
  }, [target, bubble, light]);
  useLayoutEffect(() => {
    let frame = 0;
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        follow();
      });
    };
    follow();
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('animationend', schedule, { capture: true, passive: true });
    window.addEventListener('transitionend', schedule, { capture: true, passive: true });
    const viewport = window.visualViewport;
    viewport?.addEventListener('resize', schedule, { passive: true });
    viewport?.addEventListener('scroll', schedule, { passive: true });
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    if (resizeObserver) {
      resizeObserver.observe(document.body);
      const content = document.querySelector('.ledger-content');
      if (content) resizeObserver.observe(content);
      if (bubble.current) resizeObserver.observe(bubble.current);
    }
    const mutationObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(records => {
          const ownBox = bubble.current;
          const ownSpot = light.current;
          if (records.every(r => (ownBox && ownBox.contains(r.target)) || (ownSpot && ownSpot.contains(r.target)))) return;
          schedule();
        })
      : null;
    mutationObserver?.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      if (trailingTimer.current !== 0) {
        clearTimeout(trailingTimer.current);
        trailingTimer.current = 0;
      }
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('animationend', schedule, true);
      window.removeEventListener('transitionend', schedule, true);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [follow, bubble, light, host]);
}

/** The part of the screen that the wallet's own bars leave free. A sheet covers those bars. */
function clearView(): Box {
  const seen = window.visualViewport;
  const view = { left: seen?.offsetLeft ?? 0, top: seen?.offsetTop ?? 0, width: seen?.width ?? innerWidth, height: seen?.height ?? innerHeight };
  if (topSheet() || view.width > PHONE_WIDTH) return view;
  const head = document.querySelector('.ledger-mast')?.getBoundingClientRect();
  const foot = document.querySelector('.tabbar')?.getBoundingClientRect();
  const top = Math.max(view.top, head?.bottom ?? 0);
  const bottom = Math.min(view.top + view.height, foot?.height ? foot.top : Infinity);
  return { ...view, top, height: bottom - top };
}
/** On a phone the control moves up until the bubble has room below it. */
function bringIntoView(node: HTMLElement, height: number, view: Box, phone: boolean): void {
  if (node.closest('.tabbar, .ledger-mast')) return;
  const at = node.getBoundingClientRect();
  const seen = at.top >= view.top && at.bottom <= view.top + view.height;
  if (seen && (!phone || roomAt(at, view) >= height)) return;
  if (topSheet() || !phone) { if (!seen) node.scrollIntoView({ block: 'center', behavior: 'instant' }); }
  else window.scrollBy({ top: at.top - view.top - 14, behavior: 'instant' });
}
/** Regions the desktop tutorial bubble avoids whenever a free spot exists: left navigation and active toasts. */
function protectedBy(): Box[] {
  return [...document.querySelectorAll<HTMLElement>('.ledger-mast, .toasts > *')]
    .filter(part => part.checkVisibility()).map(part => part.getBoundingClientRect());
}
/** What the person reads or presses on the page. An open sheet covers all of the rest. */
function takenBy(node: HTMLElement): Box[] {
  const sheet = node.closest('dialog');
  if (sheet) return [sheet.getBoundingClientRect()];
  return [...document.querySelectorAll<HTMLElement>('.ledger-mast, .toasts > *, .gate-sheet, .card, .picker-panel:popover-open, .screen :is(h1, h2, h3, p, button, a, input, textarea)')]
    .filter(part => !part.parentElement?.closest('.card') && part.checkVisibility()).map(part => part.getBoundingClientRect());
}
/** Only a change is written, so a resting page costs no layout. */
function write(node: HTMLElement, pixels: Record<string, number>): void {
  for (const [name, value] of Object.entries(pixels)) {
    const text = `${Math.round(value)}px`;
    if (node.style.getPropertyValue(name) !== text) node.style.setProperty(name, text);
  }
}
