import { create } from 'zustand';
import { isRecord } from '@xln/core/support/boundary-guards';
import type { XlnAssistantMessage } from '@xln/frontend/lib/ai/xln-assistant-client';

export type CopilotMode = 'closed' | 'docked' | 'full';

export type CopilotProviderKind = 'xln-default' | 'openai-compatible' | 'anthropic-compatible';

export type CopilotProviderConfig =
  | Readonly<{ kind: 'xln-default' }>
  | Readonly<{ kind: 'openai-compatible'; baseUrl: string; defaultModel: string }>
  | Readonly<{ kind: 'anthropic-compatible'; baseUrl: string; defaultModel: string }>;

export type CopilotSpotlight = Readonly<{
  route?: string;
  target: string;
  label: string;
  note?: string;
}>;

export type CopilotWalkthroughStep = Readonly<{
  route: string;
  target: string;
  instruction: string;
}>;

export type CopilotWalkthroughState = Readonly<{
  title: string;
  steps: readonly CopilotWalkthroughStep[];
  index: number;
}>;

export type CopilotMessage = Readonly<{
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  live?: boolean;
  error?: string;
}>;

export type CopilotThread = Readonly<{
  id: string;
  title: string;
  updatedAt: number;
  messages: readonly CopilotMessage[];
}>;

const MODE_KEY = 'xln-ui-copilot-mode';
const WIDTH_KEY = 'xln-ui-copilot-width';
const THREADS_KEY = 'xln-ui-copilot-threads';
const THREADS_KEY_PREFIX = 'xln-ui-copilot-threads:';
const SHARE_CONTEXT_KEY = 'xln-ui-copilot-share-context';
const PROVIDER_KEY = 'xln-ui-copilot-provider';
const API_KEY_SESSION_PREFIX = 'xln-ui-copilot-key:';

const threadStorageKey = (vaultId: string | null | undefined): string =>
  vaultId && vaultId.trim() ? `${THREADS_KEY_PREFIX}${vaultId.trim().toLowerCase()}` : THREADS_KEY;

const readActiveVaultId = (): string | null => {
  if (typeof window === 'undefined') return null;
  try {
    const id = window.localStorage.getItem('xln-ui-active-vault')?.trim();
    return id ? id.toLowerCase() : null;
  } catch {
    return null;
  }
};

const readShareContext = (): boolean => {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(SHARE_CONTEXT_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
};

export const DEFAULT_DOCK_WIDTH = 380;
export const MIN_DOCK_WIDTH = 300;
export const MAX_DOCK_WIDTH = 560;

export const clampDockWidth = (width: number): number =>
  Math.min(MAX_DOCK_WIDTH, Math.max(MIN_DOCK_WIDTH, Math.round(width)));

const readJsonUnknown = (key: string): unknown => {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
};

const readProvider = (): CopilotProviderConfig => {
  const raw = readJsonUnknown(PROVIDER_KEY);
  if (!isRecord(raw)) return { kind: 'xln-default' };
  const kind = raw['kind'];
  const baseUrl = raw['baseUrl'];
  const defaultModel = raw['defaultModel'];
  if (
    (kind === 'openai-compatible' || kind === 'anthropic-compatible') &&
    typeof baseUrl === 'string' &&
    typeof defaultModel === 'string'
  ) {
    return { kind, baseUrl, defaultModel };
  }
  return { kind: 'xln-default' };
};

const writeStorage = (key: string, value: string): void => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
};

const readMode = (): CopilotMode => {
  if (typeof window === 'undefined') return 'closed';
  try {
    const raw = window.localStorage.getItem(MODE_KEY);
    return raw === 'docked' || raw === 'full' ? raw : 'closed';
  } catch {
    return 'closed';
  }
};

const readWidth = (): number => {
  if (typeof window === 'undefined') return DEFAULT_DOCK_WIDTH;
  try {
    const raw = Number(window.localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(raw) ? clampDockWidth(raw) : DEFAULT_DOCK_WIDTH;
  } catch {
    return DEFAULT_DOCK_WIDTH;
  }
};

const newId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const makeThread = (title = 'New conversation'): CopilotThread => ({
  id: newId('thread'),
  title,
  updatedAt: Date.now(),
  messages: [],
});

const isCopilotMessage = (value: unknown): value is CopilotMessage =>
  isRecord(value) &&
  typeof value['id'] === 'string' &&
  (value['role'] === 'user' || value['role'] === 'assistant') &&
  typeof value['content'] === 'string' &&
  typeof value['createdAt'] === 'number' &&
  (value['live'] === undefined || typeof value['live'] === 'boolean') &&
  (value['error'] === undefined || typeof value['error'] === 'string');

const isCopilotThread = (value: unknown): value is CopilotThread =>
  isRecord(value) &&
  typeof value['id'] === 'string' &&
  typeof value['title'] === 'string' &&
  typeof value['updatedAt'] === 'number' &&
  Array.isArray(value['messages']) &&
  value['messages'].every(isCopilotMessage);

const stripStoredMessage = (message: CopilotMessage): CopilotMessage => ({
  id: message.id,
  role: message.role,
  content: message.content,
  createdAt: message.createdAt,
  ...(message.live ? { live: true } : {}),
  ...(message.error ? { error: message.error } : {}),
});

const stripStoredThread = (thread: CopilotThread): CopilotThread => ({
  id: thread.id,
  title: thread.title,
  updatedAt: thread.updatedAt,
  messages: thread.messages.map(stripStoredMessage),
});

/**
 * Sanitizes stored threads loaded from localStorage:
 * - Drops plaintext `contextJson` from previously stored messages.
 * - Marks any turn that carried `contextJson` AND its immediately following assistant reply as `live: true`
 *   so docs-only history never sends earlier wallet answers.
 */
export const sanitizeStoredThreads = (raw: unknown): { threads: CopilotThread[]; migrated: boolean } => {
  if (!Array.isArray(raw)) return { threads: [makeThread()], migrated: false };
  let migrated = false;
  const threads: CopilotThread[] = [];
  for (const rawThread of raw) {
    if (!isCopilotThread(rawThread)) {
      migrated = true;
      continue;
    }
    const messages: CopilotMessage[] = [];
    let markNextAssistantLive = false;
    for (const rawMsg of rawThread.messages) {
      const hadContextPayload = isRecord(rawMsg) && 'contextJson' in rawMsg;
      if (hadContextPayload) migrated = true;
      const isLive = rawMsg.live === true || hadContextPayload || (markNextAssistantLive && rawMsg.role === 'assistant');
      markNextAssistantLive = hadContextPayload && rawMsg.role === 'user';
      messages.push({
        id: rawMsg.id,
        role: rawMsg.role,
        content: rawMsg.content,
        createdAt: rawMsg.createdAt,
        ...(isLive ? { live: true } : {}),
        ...(rawMsg.error ? { error: rawMsg.error } : {}),
      });
    }
    threads.push({
      id: rawThread.id,
      title: rawThread.title,
      updatedAt: rawThread.updatedAt,
      messages,
    });
  }
  const normalized = threads.length > 0 ? threads.slice(0, 30) : [makeThread()];
  return { threads: normalized, migrated };
};

const initialThreads = (vaultId: string | null = readActiveVaultId()): CopilotThread[] => {
  if (typeof window !== 'undefined' && vaultId !== null) {
    try {
      window.localStorage.removeItem(THREADS_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  const { threads, migrated } = sanitizeStoredThreads(readJsonUnknown(threadStorageKey(vaultId)));
  if (migrated) persistThreads(threads, vaultId);
  return threads;
};

let streamAbortHandler: (() => void) | null = null;
export const registerCopilotStreamAbort = (fn: (() => void) | null): void => {
  streamAbortHandler = fn;
};

const persistThreads = (
  threads: readonly CopilotThread[],
  vaultId: string | null = useCopilotStore?.getState ? useCopilotStore.getState().activeVaultId : readActiveVaultId(),
): void => {
  writeStorage(threadStorageKey(vaultId), JSON.stringify(threads.slice(0, 30).map(stripStoredThread)));
};

export const clearCopilotVaultThreads = (vaultId: string | null | undefined): void => {
  const normalized = vaultId?.trim().toLowerCase() || null;
  const key = threadStorageKey(normalized);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(key);
      window.localStorage.removeItem(THREADS_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  const current = useCopilotStore.getState();
  if (normalized === current.activeVaultId) {
    streamAbortHandler?.();
    const fresh = makeThread();
    useCopilotStore.setState({
      activeVaultId: null,
      streaming: false,
      activeSpotlight: null,
      activeWalkthrough: null,
      threads: [fresh],
      activeThreadId: fresh.id,
    });
  }
};

export const buildCopilotHistory = (
  messages: readonly CopilotMessage[],
  includeLive: boolean,
  limit = 12,
): XlnAssistantMessage[] =>
  messages
    .filter(m => !m.error && m.content.trim().length > 0 && (includeLive || !m.live))
    .slice(-limit)
    .map(m => ({ role: m.role, content: m.content }));

export const getCopilotApiKey = (kind: CopilotProviderKind): string => {
  if (typeof window === 'undefined' || kind === 'xln-default') return '';
  try {
    return window.sessionStorage.getItem(API_KEY_SESSION_PREFIX + kind) ?? '';
  } catch {
    return '';
  }
};

export const setCopilotApiKey = (kind: CopilotProviderKind, key: string): void => {
  if (typeof window === 'undefined' || kind === 'xln-default') return;
  try {
    if (key.trim()) window.sessionStorage.setItem(API_KEY_SESSION_PREFIX + kind, key.trim());
    else window.sessionStorage.removeItem(API_KEY_SESSION_PREFIX + kind);
  } catch {
    // Ignore storage errors.
  }
};

export type CopilotStore = {
  mode: CopilotMode;
  dockWidth: number;
  returnTo: string;
  shareContext: boolean;
  activeVaultId: string | null;
  provider: CopilotProviderConfig;
  model: string;
  threads: readonly CopilotThread[];
  activeThreadId: string;
  streaming: boolean;
  activeSpotlight: CopilotSpotlight | null;
  activeWalkthrough: CopilotWalkthroughState | null;

  setMode: (mode: CopilotMode) => void;
  setDockWidth: (width: number) => void;
  setReturnTo: (path: string) => void;
  setShareContext: (share: boolean) => void;
  syncActiveVault: (vaultId: string | null) => void;
  setProvider: (provider: CopilotProviderConfig) => void;
  setModel: (model: string) => void;
  setStreaming: (streaming: boolean) => void;
  setSpotlight: (spotlight: CopilotSpotlight | null) => void;
  startWalkthrough: (title: string, steps: readonly CopilotWalkthroughStep[]) => void;
  stepWalkthrough: (delta: number) => void;
  clearWalkthrough: () => void;

  createThread: () => string;
  selectThread: (id: string) => void;
  deleteThread: (id: string) => void;
  appendMessage: (threadId: string, message: Omit<CopilotMessage, 'id' | 'createdAt'>) => string;
  updateMessage: (threadId: string, messageId: string, patch: Partial<Pick<CopilotMessage, 'content' | 'error'>>) => void;
};

const bootVaultId = readActiveVaultId();
const rawBootThreads = initialThreads(bootVaultId);
const initialBootThread = rawBootThreads[0] ?? makeThread();
const bootThreads = rawBootThreads.length > 0 ? rawBootThreads : [initialBootThread];

export const useCopilotStore = create<CopilotStore>((set, get) => ({
  mode: readMode(),
  dockWidth: readWidth(),
  returnTo: '/',
  shareContext: readShareContext(),
  activeVaultId: bootVaultId,
  provider: readProvider(),
  model: '',
  threads: bootThreads,
  activeThreadId: initialBootThread.id,
  streaming: false,
  activeSpotlight: null,
  activeWalkthrough: null,

  setMode: mode => {
    writeStorage(MODE_KEY, mode);
    set({ mode });
  },
  setDockWidth: width => {
    const dockWidth = clampDockWidth(width);
    writeStorage(WIDTH_KEY, String(dockWidth));
    set({ dockWidth });
  },
  setReturnTo: returnTo => {
    if (returnTo && !returnTo.startsWith('/copilot')) set({ returnTo });
  },
  setShareContext: shareContext => {
    writeStorage(SHARE_CONTEXT_KEY, shareContext ? '1' : '0');
    set({ shareContext });
  },
  syncActiveVault: vaultId => {
    const normalized = vaultId?.trim().toLowerCase() || null;
    if (normalized === get().activeVaultId) return;
    streamAbortHandler?.();
    const loaded = initialThreads(normalized);
    const first = loaded[0] ?? makeThread();
    set({
      activeVaultId: normalized,
      streaming: false,
      activeSpotlight: null,
      activeWalkthrough: null,
      threads: loaded.length > 0 ? loaded : [first],
      activeThreadId: first.id,
    });
  },
  setProvider: provider => {
    writeStorage(PROVIDER_KEY, JSON.stringify(provider));
    set({ provider, model: provider.kind === 'xln-default' ? '' : provider.defaultModel });
  },
  setModel: model => set({ model }),
  setStreaming: streaming => set({ streaming }),
  setSpotlight: activeSpotlight => set({ activeSpotlight }),
  startWalkthrough: (title, steps) => {
    const first = steps[0];
    if (!first) return;
    set({
      activeWalkthrough: { title, steps, index: 0 },
      activeSpotlight: { route: first.route, target: first.target, label: `${title} (1/${steps.length})`, note: first.instruction },
    });
  },
  stepWalkthrough: delta => {
    const current = get().activeWalkthrough;
    if (!current) return;
    const nextIndex = current.index + delta;
    if (nextIndex < 0 || nextIndex >= current.steps.length) {
      set({ activeWalkthrough: null, activeSpotlight: null });
      return;
    }
    const step = current.steps[nextIndex];
    if (!step) {
      set({ activeWalkthrough: null, activeSpotlight: null });
      return;
    }
    set({
      activeWalkthrough: { ...current, index: nextIndex },
      activeSpotlight: {
        route: step.route,
        target: step.target,
        label: `${current.title} (${nextIndex + 1}/${current.steps.length})`,
        note: step.instruction,
      },
    });
  },
  clearWalkthrough: () => set({ activeWalkthrough: null, activeSpotlight: null }),

  createThread: () => {
    const thread = makeThread();
    const threads = [thread, ...get().threads].slice(0, 30);
    persistThreads(threads);
    set({ threads, activeThreadId: thread.id });
    return thread.id;
  },
  selectThread: activeThreadId => set({ activeThreadId }),
  deleteThread: id => {
    const remaining = get().threads.filter(thread => thread.id !== id);
    const nextThread = remaining[0] ?? makeThread();
    const threads = remaining.length > 0 ? remaining : [nextThread];
    persistThreads(threads);
    set(state => ({
      threads,
      activeThreadId: state.activeThreadId === id ? nextThread.id : state.activeThreadId,
    }));
  },
  appendMessage: (threadId, draft) => {
    const message: CopilotMessage = {
      id: newId('msg'),
      createdAt: Date.now(),
      ...draft,
    };
    const threads = get().threads.map(thread => {
      if (thread.id !== threadId) return thread;
      const title = thread.messages.length === 0 && draft.role === 'user'
        ? draft.content.trim().slice(0, 48) || 'Conversation'
        : thread.title;
      return { ...thread, title, updatedAt: message.createdAt, messages: [...thread.messages, message] };
    });
    persistThreads(threads);
    set({ threads });
    return message.id;
  },
  updateMessage: (threadId, messageId, patch) => {
    const threads = get().threads.map(thread =>
      thread.id !== threadId
        ? thread
        : {
            ...thread,
            updatedAt: Date.now(),
            messages: thread.messages.map(msg => (msg.id === messageId ? { ...msg, ...patch } : msg)),
          },
    );
    persistThreads(threads);
    set({ threads });
  },
}));
