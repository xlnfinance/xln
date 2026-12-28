import type { RuntimeAdapter, RuntimeAdapterFrameReceiptResponse } from '../../../../../core/node/api/runtime-adapter/types';
import { RuntimeNotificationFeed, type RuntimeNotificationPage } from '../../../../../core/node/api/runtime-adapter/read/notification-feed';

const PAYMENT_TERMINAL_EVENT_NAMES = [
  'HtlcFinalized',
  'HtlcReceived',
  'DirectPaymentReceived',
  'HtlcFailed',
  'SettlementRefused',
] as const;

export type PaymentTerminalEventName = typeof PAYMENT_TERMINAL_EVENT_NAMES[number];

/** How every other command ended. A View that shows them asks for them. */
const COMMAND_OUTCOME_EVENT_NAMES = [
  'PaymentSent',
  'PaymentFailed',
  'CommandRefused',
  'SwapFilled',
  'SwapClosed',
  'CrossSwapClosed',
] as const;

type CommandOutcomeEventName = typeof COMMAND_OUTCOME_EVENT_NAMES[number];

export type DesktopPaymentBridge = {
  setUnreadCount: (count: number) => void;
  onWalletFocus?: (listener: (focused: boolean) => void) => () => void;
};

export type PaymentTerminalLog = {
  id: number;
  message: string;
  entityId?: string;
  data?: Record<string, unknown>;
};

export type PaymentTerminalReceipt = {
  height: number;
  logs: PaymentTerminalLog[];
};

export type PaymentTerminalReceiptPage = {
  scannedThroughHeight: number;
  incoming?: RuntimeNotificationPage['incoming'];
  receipts: PaymentTerminalReceipt[];
};

export type PaymentTerminalEvent = {
  runtimeId: string;
  height: number;
  name: PaymentTerminalEventName;
  data: Record<string, unknown>;
};

export type CommandOutcomeEvent = Omit<PaymentTerminalEvent, 'name'> & { name: CommandOutcomeEventName };

export type PaymentTerminalObservation = {
  runtimeId: string;
  entityId: string;
  height: number;
  connected: boolean;
};

export type PaymentTerminalReadRequest = {
  runtimeId: string;
  entityId: string;
  fromHeight: number;
  toHeight: number;
};

let counter: DesktopPaymentBridge | undefined;
/** The hidden page of the Chrome extension counts as the desktop app does: for the Entity of every network, not only the selected one. */
export const countPaymentsWith = (bridge: DesktopPaymentBridge): void => { counter = bridge; };
const desktopBridge = () => counter ?? (globalThis as { xlnDesktop?: DesktopPaymentBridge }).xlnDesktop;

// Browsers need only the selected wallet's receipts, including on older remote nodes.
export async function readTerminalPage(
  adapter: Pick<RuntimeAdapter, 'read'>,
  { fromHeight, toHeight, entityId }: PaymentTerminalReadRequest,
  includeOutcomes = false,
): Promise<PaymentTerminalReceiptPage> {
  const eventNames: string[] = [...PAYMENT_TERMINAL_EVENT_NAMES];
  if (includeOutcomes) eventNames.push('HtlcInitiated', ...COMMAND_OUTCOME_EVENT_NAMES);
  const query = { fromHeight, toHeight, entityId, eventNames, limit: 500 };
  if (desktopBridge()) {
    const page = await adapter.read<RuntimeNotificationPage>('notification-feed', query);
    return { scannedThroughHeight: page.toHeight, receipts: page.receipts, incoming: page.incoming };
  }
  const page = await adapter.read<RuntimeAdapterFrameReceiptResponse>('frame-receipts', query);
  return { scannedThroughHeight: page.toHeight, receipts: page.receipts };
}

type PaymentTerminalMonitorDeps = {
  readPage: (request: PaymentTerminalReadRequest) => Promise<PaymentTerminalReceiptPage>;
  onEvent: (event: PaymentTerminalEvent) => void;
  onOutcome?: (event: CommandOutcomeEvent) => void;
  desktop?: DesktopPaymentBridge;
  onError: (error: unknown) => void;
  cursorStore?: Map<string, number>;
  seenEventStore?: Map<string, number>;
  waitBeforeRetry?: () => Promise<void>;
  isRetryableGapError?: (error: unknown) => boolean;
  maxGapRetries?: number;
};

// A View can be recreated while a durable frame read is in flight. Its
// successor must resume the last unconsumed frame instead of baselining past it.
export const sharedPaymentTerminalCursorStore = new Map<string, number>();
export const sharedPaymentTerminalSeenEventStore = new Map<string, number>();

/** A Runtime that goes on from another copy has no frames below that copy, so its old place in the journal leads nowhere. */
export function forgetPaymentTerminalCursor(runtimeId: string): void {
  const owner = `${normalizeId(runtimeId)}:`;
  for (const key of sharedPaymentTerminalCursorStore.keys()) {
    if (key.startsWith(owner)) sharedPaymentTerminalCursorStore.delete(key);
  }
}

const PAGE_SIZE = 500;
const DEFAULT_MAX_GAP_RETRIES = 20;
const DEFAULT_RETRY_MS = 100;
const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/;

const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();

const isTerminalEventName = (value: unknown): value is PaymentTerminalEventName =>
  PAYMENT_TERMINAL_EVENT_NAMES.includes(value as PaymentTerminalEventName);

const isOutcomeEventName = (value: unknown): value is CommandOutcomeEventName =>
  COMMAND_OUTCOME_EVENT_NAMES.includes(value as CommandOutcomeEventName);

const isOutcomeEvent = (event: PaymentTerminalEvent | CommandOutcomeEvent): event is CommandOutcomeEvent =>
  isOutcomeEventName(event.name);

const logMatchesEntity = (log: PaymentTerminalLog, entityId: string): boolean => {
  const hintedEntityId = normalizeId(log.entityId ?? log.data?.['entityId']);
  return hintedEntityId === entityId;
};

const terminalEventKey = (
  runtimeId: string,
  entityId: string,
  receipt: PaymentTerminalReceipt,
  log: PaymentTerminalLog,
): string => {
  if (log.message === 'DirectPaymentReceived') {
    const paymentId = log.data?.['paymentId'];
    if (typeof paymentId !== 'string' || !paymentId) throw new Error('RECEIPT_PAYMENT_ID_MISSING');
    return `${runtimeId}:${entityId}:direct:${paymentId}`;
  }
  return `${runtimeId}:${entityId}:${receipt.height}:${log.id}:${log.message}`;
};

const defaultWaitBeforeRetry = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, DEFAULT_RETRY_MS));

const defaultIsRetryableGapError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error || '');
  return /E_NOT_FOUND|frame receipt history is unavailable|PAYMENT_TERMINAL_RECEIPT_GAP/i.test(message);
};

const terminalEventFromLog = (
  runtimeId: string,
  entityId: string,
  receipt: PaymentTerminalReceipt,
  log: PaymentTerminalLog,
): PaymentTerminalEvent | CommandOutcomeEvent | null => {
  if (!logMatchesEntity(log, entityId)) return null;
  const data = log.data && typeof log.data === 'object' ? log.data : {};
  if (isTerminalEventName(log.message)) return { runtimeId, height: receipt.height, name: log.message, data };
  if (isOutcomeEventName(log.message)) return { runtimeId, height: receipt.height, name: log.message, data };
  return null;
};

class PaymentTerminalMonitor {
  private readonly desktop: DesktopPaymentBridge | undefined;
  private feed?: RuntimeNotificationFeed;
  private focused = false;
  private readonly unsubscribeFocus: (() => void) | undefined;
  private lastUnread = -1;
  private publish(count: number): void {
    if (count === this.lastUnread) return;
    this.desktop?.setUnreadCount(count);
    this.lastUnread = count;
  }
  private readonly waitBeforeRetry: () => Promise<void>;
  private readonly isRetryableGapError: (error: unknown) => boolean;
  private readonly maxGapRetries: number;
  private readonly cursorStore: Map<string, number>;
  private readonly seenEventStore: Map<string, number>;
  private generation = 0;
  private activeKey = '';
  private activeRuntimeId = '';
  private activeEntityId = '';
  private nextHeight = 1;
  private targetHeight = 0;
  private draining = false;
  private paused = true;

  constructor(private readonly deps: PaymentTerminalMonitorDeps) {
    this.desktop = deps.desktop ?? desktopBridge();
    this.unsubscribeFocus = this.desktop?.onWalletFocus?.(focused => {
      this.focused = focused;
      if (focused && this.feed) this.publish(this.feed.markRead());
    });
    this.waitBeforeRetry = deps.waitBeforeRetry ?? defaultWaitBeforeRetry;
    this.isRetryableGapError = deps.isRetryableGapError ?? defaultIsRetryableGapError;
    this.maxGapRetries = deps.maxGapRetries ?? DEFAULT_MAX_GAP_RETRIES;
    this.cursorStore = deps.cursorStore ?? new Map<string, number>();
    this.seenEventStore = deps.seenEventStore ?? new Map<string, number>();
  }

  observe(observation: PaymentTerminalObservation): void {
    const runtimeId = normalizeId(observation.runtimeId);
    const entityId = normalizeId(observation.entityId);
    const height = Math.max(0, Math.floor(Number(observation.height || 0)));
    const valid = observation.connected && Boolean(runtimeId) && ENTITY_ID_RE.test(entityId);
    if (!valid) {
      this.pause();
      return;
    }
    const key = `${runtimeId}:${entityId}`;
    const replaced = key === this.activeKey && !this.cursorStore.has(key);
    if (this.desktop && (runtimeId !== this.activeRuntimeId || !this.feed || replaced)) {
      this.feed = new RuntimeNotificationFeed(height);
      this.publish(0);
    } else if (this.feed && height < this.feed.through) {
      this.publish(this.feed.advance(height, []));
    }
    this.paused = false;
    // Shared dedupe survives View remounts, so clean it from the durable head
    // itself rather than from this monitor instance's previous observation.
    // A Runtime rollback may happen while no View exists; the successor must
    // replay rewritten heights even when their log identity matches the old WAL.
    this.forgetEventsAfterHeight(key, height);
    const rolledBack = key === this.activeKey && height < this.targetHeight;
    if (key !== this.activeKey || rolledBack || replaced) {
      this.reset({ ...observation, runtimeId, entityId, height });
      this.startDrain();
      return;
    }
    this.targetHeight = Math.max(this.targetHeight, height);
    this.startDrain();
  }

  stop(): void {
    this.unsubscribeFocus?.();
    this.reset();
  }

  private reset(observation?: PaymentTerminalObservation): void {
    this.generation += 1;
    this.activeRuntimeId = normalizeId(observation?.runtimeId);
    this.activeEntityId = normalizeId(observation?.entityId);
    this.activeKey = observation ? `${this.activeRuntimeId}:${this.activeEntityId}` : '';
    const height = Math.max(0, Math.floor(Number(observation?.height || 0)));
    const storedNextHeight = this.activeKey ? this.cursorStore.get(this.activeKey) : undefined;
    this.nextHeight = Math.max(1, Math.min(storedNextHeight ?? height + 1, height + 1));
    if (this.feed) this.nextHeight = Math.min(this.nextHeight, this.feed.through + 1);
    this.targetHeight = height;
    this.paused = !observation;
    if (this.activeKey) this.rememberCursor(this.nextHeight);
  }

  private pause(): void {
    if (!this.paused) this.generation += 1;
    this.paused = true;
  }

  private startDrain(): void {
    if (this.paused || this.draining || this.nextHeight > this.targetHeight) return;
    void this.drain(this.generation);
  }

  private async drain(expectedGeneration: number): Promise<void> {
    this.draining = true;
    let failed = false;
    try {
      while (this.generation === expectedGeneration && this.nextHeight <= this.targetHeight) {
        if (!await this.readCurrentPage(expectedGeneration)) return;
      }
    } catch (error) {
      failed = true;
      if (this.generation === expectedGeneration) this.deps.onError(error);
    } finally {
      this.draining = false;
      if (!failed || this.generation !== expectedGeneration) this.startDrain();
    }
  }

  private async readCurrentPage(expectedGeneration: number): Promise<boolean> {
    const pageEnd = Math.min(this.targetHeight, this.nextHeight + PAGE_SIZE - 1);
    for (let attempt = 0; this.generation === expectedGeneration; attempt += 1) {
      const page = await this.tryReadPage(pageEnd, attempt);
      if (!page || this.generation !== expectedGeneration) return false;
      if (page.scannedThroughHeight >= pageEnd) {
        this.emitPageEvents(page, expectedGeneration);
        if (this.generation !== expectedGeneration) return false;
        if (this.feed && pageEnd > this.feed.through) {
          if (!page.incoming) throw new Error('RUNTIME_NOTIFICATION_FEED_MISSING');
          const count = this.feed.advance(pageEnd, page.incoming);
          this.publish(this.focused ? this.feed.markRead() : count);
        }
        this.nextHeight = pageEnd + 1;
        this.rememberCursor(this.nextHeight);
        return true;
      }
      if (attempt >= this.maxGapRetries) {
        throw new Error(`PAYMENT_TERMINAL_RECEIPT_GAP:${this.nextHeight}-${pageEnd}`);
      }
      await this.waitBeforeRetry();
    }
    return false;
  }

  private async tryReadPage(pageEnd: number, attempt: number): Promise<PaymentTerminalReceiptPage | null> {
    try {
      return await this.deps.readPage({
        runtimeId: this.activeRuntimeId,
        entityId: this.activeEntityId,
        fromHeight: this.nextHeight,
        toHeight: pageEnd,
      });
    } catch (error) {
      if (!this.isRetryableGapError(error) || attempt >= this.maxGapRetries) throw error;
      return { scannedThroughHeight: this.nextHeight - 1, receipts: [] };
    }
  }

  private emitPageEvents(page: PaymentTerminalReceiptPage, expectedGeneration: number): void {
    if (this.generation !== expectedGeneration) return;
    for (const receipt of page.receipts) {
      for (const log of receipt.logs) {
        const event = terminalEventFromLog(this.activeRuntimeId, this.activeEntityId, receipt, log);
        if (!event) continue;
        const key = terminalEventKey(this.activeRuntimeId, this.activeEntityId, receipt, log);
        if (this.seenEventStore.has(key)) continue;
        if (isOutcomeEvent(event)) this.deps.onOutcome?.(event);
        else this.deps.onEvent(event);
        this.rememberEvent(key, receipt.height);
      }
    }
  }

  private rememberEvent(key: string, height: number): void {
    this.seenEventStore.set(key, height);
    if (this.seenEventStore.size <= 1000) return;
    const oldest = this.seenEventStore.keys().next().value;
    if (oldest) this.seenEventStore.delete(oldest);
  }

  private forgetEventsAfterHeight(activeKey: string, height: number): void {
    const prefix = `${activeKey}:`;
    for (const [key, eventHeight] of this.seenEventStore) {
      if (key.startsWith(prefix) && eventHeight > height) this.seenEventStore.delete(key);
    }
  }

  private rememberCursor(nextHeight: number): void {
    this.cursorStore.set(this.activeKey, nextHeight);
    if (this.cursorStore.size <= 200) return;
    const oldest = this.cursorStore.keys().next().value;
    if (oldest) this.cursorStore.delete(oldest);
  }
}

export const createPaymentTerminalMonitor = (deps: PaymentTerminalMonitorDeps) =>
  new PaymentTerminalMonitor(deps);
