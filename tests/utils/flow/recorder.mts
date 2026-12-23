/**
 * Records a browser test as a sequence of plain steps: a sentence, the pictures at its end, what the
 * machines committed meanwhile and the browser console errors. The QA page shows these files.
 *
 * Off unless XLN_FLOW_DIR names the run directory, so release gates run exactly the test they always ran.
 * A spec that switches its video off is never recorded: only its steps, times and result are written.
 * A step lasts until the next one starts. `test.step('...')` and `flowStep('...')` both start a step.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { Browser, BrowserContext, Page, test as playwrightTest, TestInfo, TestStepInfo } from '@playwright/test';
import type { FlowTest } from '../../../core/qa/flow/evidence';
import { redactQaSecretText } from '../../../core/qa/redact';
import type { StorageHead } from '../../../core/node/storage/types';
import type { RuntimeAdapterFrameSummary } from '../../../core/node/api/runtime-adapter/resolve';
import type { RuntimeAdapterActivityPage, RuntimeAdapterReadQuery } from '../../../core/node/api/runtime-adapter/types';

type FlowStep = FlowTest['steps'][number];
type MachineLine = FlowStep['machines'][number];

const ROOT = process.env['XLN_FLOW_DIR'];
const REPO = process.env['XLN_FLOW_REPO'] ?? '';
const MAX_PICTURES = 4;
/** The newest frames of a step are described; a longer step says how many it had. */
const MAX_FRAMES = 12;
const PICTURE_MS = 4_000;
const MACHINES_MS = 3_000;

type Reads = {
  head: () => Promise<StorageHead>;
  frame: (height: number) => Promise<RuntimeAdapterFrameSummary>;
  activity: (query: RuntimeAdapterReadQuery) => Promise<RuntimeAdapterActivityPage>;
};
type ReactAdapter = { read: <T>(path: string, query?: RuntimeAdapterReadQuery) => Promise<T> };
/** React exposes a function that returns its adapter, Svelte an object with named queries. */
type DebugWindow = Window & { __xln?: { adapter?: (() => ReactAdapter | null) | { query: Reads } } };

const clean = (value: string): string =>
  // The round trip through UTF-8 replaces half of a pair cut by the length limit.
  Buffer.from(redactQaSecretText(value.replace(/\u001b\[[0-9;]*m/g, '')).slice(0, 2_000)).toString('utf8');
const reason = (error: unknown): string => clean(error instanceof Error ? error.message : String(error)).split('\n')[0] || 'unknown';

const within = async <T,>(ms: number, work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1_000} s`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
};

const readMachines = (page: Page, seen: Record<string, number>, limit: number) => page.evaluate(async input => {
  const adapter = (window as DebugWindow).__xln?.adapter;
  const react = typeof adapter === 'function' ? adapter() : null;
  const reads: Reads | null = react
    ? {
        head: () => react.read('head'),
        frame: height => react.read(`frame/${height}`),
        activity: query => react.read('activity', query),
      }
    : adapter && typeof adapter === 'object' ? adapter.query : null;
  if (!reads) return null;
  const head = await reads.head();
  const height = Number(head.latestHeight);
  if (height < 1) return null;
  const activity = await reads.activity({ beforeHeight: height + 1, limit: 50, scanLimit: input.limit });
  const runtime = activity.runtimeId ?? location.origin;
  const after = input.seen[runtime] ?? 0;
  const heights = Array.from({ length: Math.min(input.limit, Math.max(0, height - after)) }, (_, i) => height - i).reverse();
  const frames = await Promise.all(heights.map(value => reads.frame(value)));
  return {
    runtime, after, height,
    frames: frames.map(frame => ({
      height: frame.height, timestamp: frame.timestamp, hash: frame.frameHash ?? '',
      ...frame.runtimeInputCounts, touchedAccounts: frame.touchedCounts.accounts, touchedEntities: frame.touchedCounts.entities,
    })),
    events: activity.events.filter(event => event.height > after).reverse().map(event => ({
      chain: event.kind === 'onchain', title: event.title, height: event.height,
      facts: [event.subtitle, event.status, event.txHash ?? ''].filter(Boolean).join(' · '),
    })),
  };
}, { seen, limit });

type Machines = NonNullable<Awaited<ReturnType<typeof readMachines>>>;

/** Committed frames and events as short lines; equal events of one step are counted, not repeated. */
export const describeMachines = (data: Machines, wallet: number): MachineLine[] => {
  const committed = data.height - data.after;
  if (committed < 1) return [];
  const who = wallet > 1 ? ` (wallet ${wallet})` : '';
  const total = (key: 'entityTxs' | 'touchedAccounts'): number => data.frames.reduce((sum, frame) => sum + frame[key], 0);
  const per = (text: (frame: Machines['frames'][number]) => string): string[] =>
    data.frames.filter(frame => text(frame)).map(frame => `frame ${frame.height}: ${text(frame)}`);
  const lines: MachineLine[] = [{
    machine: 'Runtime',
    text: (committed === 1 ? `Committed frame ${data.height}` : `Committed ${committed} frames, ${data.after + 1} to ${data.height}`) + who,
    details: [...(committed > data.frames.length ? [`Only the newest ${data.frames.length} frames are described.`] : []), ...per(frame => `${new Date(frame.timestamp).toISOString().slice(11, 23)}, ${frame.runtimeTxs} Runtime, ${frame.entityInputs} Entity and ${frame.jInputs} chain inputs, ${frame.hash.slice(0, 18)}`)],
  }];
  if (total('entityTxs') > 0) lines.push({
    machine: 'Entity', text: `Ran ${total('entityTxs')} Entity transactions${who}`,
    details: per(frame => frame.entityTxs ? `${frame.entityTxs} transactions, ${frame.touchedEntities} Entities changed` : ''),
  });
  if (total('touchedAccounts') > 0) lines.push({
    machine: 'Account', text: `Changed Accounts ${total('touchedAccounts')} times${who}`,
    details: per(frame => frame.touchedAccounts ? `${frame.touchedAccounts} Accounts changed` : ''),
  });
  const events = new Map<string, MachineLine>();
  for (const event of data.events) {
    const machine = event.chain ? 'Chain' : 'Account';
    const key = machine + event.title;
    const line = events.get(key) ?? { machine, text: event.title + who, details: [] };
    line.details.push(clean(`frame ${event.height}: ${event.facts}`));
    events.set(key, line);
  }
  for (const line of events.values()) {
    lines.push(line.details.length > 1 ? { ...line, text: `${line.text} ×${line.details.length}` } : line);
  }
  return lines;
};

/** The last described frame of every Runtime, kept across the tests of a file that share a wallet. */
const heights = new Map<string, number>();

class FlowRecorder {
  private readonly directory: string;
  private readonly record: FlowTest;
  private readonly pages = new Map<Page, { number: number; openedMs: number }>();
  private readonly own = new Set<BrowserContext>();
  private readonly wallets: string[] = [];
  private consoleErrors: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private finished = false;

  constructor(root: string, private readonly info: TestInfo, readonly hidden: boolean) {
    const startedAt = Date.now();
    this.directory = join(root, `test-${startedAt}-${info.workerIndex}`);
    this.record = {
      file: relative(REPO, info.file), title: info.title, hidden, startedAt, durationMs: 0, status: 'running', steps: [], videos: [],
    };
    mkdirSync(this.directory, { recursive: true });
    this.open('Prepare');
    this.save();
  }

  get videoDirectory(): string { return this.directory; }
  private get now(): number { return Date.now() - this.record.startedAt; }
  private get current(): FlowStep {
    const step = this.record.steps.at(-1);
    if (!step) throw new Error('FLOW_STEP_MISSING');
    return step;
  }

  private open(title: string): void {
    this.record.steps.push({
      title, startMs: this.now, durationMs: 0, status: 'running',
      pictures: [], machines: [], consoleErrors: [], gaps: [], error: '',
    });
  }

  private save(): void {
    this.record.durationMs = this.now;
    const path = join(this.directory, 'test.json');
    writeFileSync(path + '.tmp', JSON.stringify(this.record));
    renameSync(path + '.tmp', path);
  }

  /** A page opened before this test, by a file whose tests share one wallet, is recorded but not closed. */
  watch(context: BrowserContext, shared = false): void {
    if (this.hidden) return;
    if (!shared) this.own.add(context);
    const add = (page: Page): void => { this.pages.set(page, { number: this.pages.size + 1, openedMs: Math.max(0, this.now) }); };
    context.pages().forEach(add);
    context.on('page', add);
    context.on('console', message => { if (message.type() === 'error') this.consoleErrors.push(clean(message.text())); });
    context.on('weberror', error => { this.consoleErrors.push(clean(String(error.error()))); });
    const close = context.close.bind(context);
    context.close = async options => {
      await this.inOrder(() => this.look());
      await close(options);
    };
  }

  /** Two wallets may start steps at the same moment; the record stays one line of time. */
  private inOrder(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work);
    this.queue = next;
    return next;
  }

  /** Fill the current step with what is visible now. Failing to look never changes the result of the test. */
  private async look(): Promise<void> {
    if (this.finished || this.hidden) return;
    const startedAt = Date.now();
    const step = this.current;
    const open = [...this.pages].filter(([page]) => !page.isClosed() && page.url() !== 'about:blank').slice(-MAX_PICTURES);
    await Promise.all(open.map(async ([page, { number }]) => {
      const name = `step-${this.record.steps.length}-page-${number}.jpg`;
      try {
        await page.screenshot({ path: join(this.directory, name), type: 'jpeg', quality: 60, timeout: PICTURE_MS });
        const file = `${basename(this.directory)}/${name}`;
        if (!step.pictures.includes(file)) step.pictures.push(file);
      } catch (error) {
        step.gaps.push(`No picture of page ${number}: ${reason(error)}`);
      }
      try {
        const data = await within(MACHINES_MS, readMachines(page, Object.fromEntries(heights), MAX_FRAMES));
        if (!data || data.height <= (heights.get(data.runtime) ?? 0)) return;
        heights.set(data.runtime, data.height);
        if (!this.wallets.includes(data.runtime)) this.wallets.push(data.runtime);
        step.machines.push(...describeMachines(data, this.wallets.indexOf(data.runtime) + 1));
      } catch (error) {
        step.gaps.push(`No machine record of page ${number}: ${reason(error)}`);
      }
    }));
    step.pictures.sort();
    step.consoleErrors.push(...this.consoleErrors.splice(0).filter(Boolean));
    // Looking takes time that belongs to the recorder, not to the scenario.
    if (this.info.timeout > 0) this.info.setTimeout(this.info.timeout + Date.now() - startedAt);
  }

  private closeStep(status: 'passed' | 'failed', error = ''): void {
    const step = this.current;
    step.durationMs = this.now - step.startMs;
    step.status = status;
    step.error = error;
  }

  step(title: string): Promise<void> {
    return this.inOrder(async () => {
      if (this.finished) return;
      await this.look();
      this.closeStep('passed');
      // Nothing worth a step happened before the first sentence.
      const { title: name, pictures, durationMs } = this.current;
      if (this.record.steps.length === 1 && name === 'Prepare' && (pictures.length === 0 || durationMs < 500)) this.record.steps.pop();
      this.open(title);
      this.save();
    });
  }

  /** After the test body and its hooks, while its pages are still open. */
  finish(): Promise<void> {
    return this.inOrder(async () => {
      await this.look();
      this.finished = true;
      const passed = this.info.status === 'passed';
      const errors = this.info.errors.map(error => {
        const line = /(?:ui\/|frontend\/)?tests\/[\w./-]+:\d+/.exec(error.stack ?? '')?.[0];
        // The text of an error quotes the screen and the typed values.
        const text = this.hidden ? 'The error text is not kept.' : clean(error.message ?? error.value ?? 'Unknown error');
        return text + (line ? `\nat ${line}` : '');
      });
      this.closeStep(passed ? 'passed' : 'failed', passed ? '' : errors.join('\n\n') || `The test ended as ${this.info.status}.`);
      if (this.record.steps.length === 1 && this.current.title === 'Prepare') this.current.title = this.record.title;
      this.record.status = passed ? 'passed' : 'failed';
      this.save();
    });
  }

  /** After every page of the test is closed: only then are its videos complete. */
  async keepVideos(): Promise<void> {
    for (const context of this.own) await context.close();
    for (const [page, { number, openedMs }] of this.pages) {
      const video = this.own.has(page.context()) ? page.video() : null;
      if (!video) continue;
      const name = `video-${number}.webm`;
      renameSync(await video.path(), join(this.directory, name));
      this.record.videos.push({ file: `${basename(this.directory)}/${name}`, startMs: openedMs });
    }
    this.save();
  }
}

type RecorderGlobal = typeof globalThis & { __xlnFlowRecorder?: FlowRecorder | null };
const active = (): FlowRecorder | null => (globalThis as RecorderGlobal).__xlnFlowRecorder ?? null;

/** Start the next step of the scenario: one plain sentence about what the person does. */
export const flowStep = async (sentence: string): Promise<void> => { await active()?.step(sentence); };

const patched = new WeakSet<Browser>();
/** Browsers outlive tests and other helpers wrap them too, so each is patched once and asks who records now. */
const observe = (browser: Browser): void => {
  if (patched.has(browser)) return;
  patched.add(browser);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async options => {
    const recorder = active();
    const context = await newContext(recorder && !recorder.hidden
      ? { ...options, recordVideo: { ...options?.recordVideo, dir: recorder.videoDirectory } }
      : options);
    recorder?.watch(context);
    return context;
  };
};

type PlaywrightTest = typeof playwrightTest;

export const recordFlows = (base: PlaywrightTest): PlaywrightTest => {
  if (!ROOT) return base;
  const recorded = base.extend<{ flowRecorder: FlowRecorder; flowEnd: void }>({
    flowRecorder: [async ({ browser, video }, use, info) => {
      const recorder = new FlowRecorder(ROOT, info, (typeof video === 'string' ? video : video.mode) === 'off');
      (globalThis as RecorderGlobal).__xlnFlowRecorder = recorder;
      observe(browser);
      for (const context of browser.contexts()) recorder.watch(context, true);
      await use(recorder);
      (globalThis as RecorderGlobal).__xlnFlowRecorder = null;
      await recorder.keepVideos();
    }, { auto: true }],
    // Depends on the context only to end before it closes.
    flowEnd: [async ({ flowRecorder, context: _context }, use) => {
      await use();
      await flowRecorder.finish();
    }, { auto: true }],
  });
  const { step } = recorded;
  const named = async <T,>(
    title: string, body: (info: TestStepInfo) => T | Promise<T>, options?: Parameters<typeof step>[2],
  ): Promise<T> => {
    await flowStep(title);
    return step(title, body, options);
  };
  recorded.step = Object.assign(named, { skip: step.skip });
  return recorded as PlaywrightTest;
};
