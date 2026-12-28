import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHref, useLocation, useNavigate } from 'react-router-dom';
import {
  Maximize2,
  Minimize2,
  PanelRight,
  Plus,
  Send,
  Square,
  X,
} from 'lucide-react';
import { siteOrigin } from '@xln/core/support/site-origin';
import { buildXlnGuideMessages, suggestedXlnGuideQuestions } from '@xln/frontend/lib/ai/xln-guide-context';
import type { XlnAssistantMessage } from '@xln/frontend/lib/ai/xln-assistant-client';
import type { MascotPresence } from '@xln/frontend/lib/components/XlnMascot/mascot-types';
import { buildPendingBatchState } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { Picker } from '../components/Picker';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { ActionCards } from './ActionCards';
import { buildCopilotLiveContext, serializeCopilotContext } from './context';
import { formatCopilotHost, isLoopbackUrl, renderCopilotMarkdown } from './markdown';
import { buildCopilotSystemPrompt, parseCopilotReply } from './protocol';
import {
  CopilotError,
  listCopilotModels,
  OFFLINE_COPY,
  streamCopilotReply,
  UNAVAILABLE_COPY,
  type CopilotModelOption,
} from './providers';
import { ProviderSettings } from './ProviderSettings';
import { buildCopilotHistory, registerCopilotStreamAbort, useCopilotStore } from './store';
import './copilot.css';

export type CopilotWorkspaceVariant = 'full' | 'docked' | 'popover';

type PromptSuggestion = Readonly<{
  text: string;
  scope: 'Docs' | 'Wallet';
}>;

// Module-level stream handle so Stop continues working after popover -> dock transitions.
let activeStreamController: AbortController | null = null;
let activeStreamMessageId: string | null = null;

export function abortCopilotStream(): void {
  activeStreamController?.abort();
  activeStreamController = null;
  activeStreamMessageId = null;
  useCopilotStore.getState().setStreaming(false);
}
registerCopilotStreamAbort(abortCopilotStream);

const isOnlineNow = (): boolean =>
  typeof navigator === 'undefined' ? true : navigator.onLine !== false;

const BALANCE_PROMPT = 'Summarize my collateralized vs unsecured balances and any risk.';
const BATCH_PROMPT = 'Explain what is currently waiting in my J-batch.';
const DISPUTE_PROMPT = 'Walk me through checking my dispute protection.';

export function CopilotWorkspace({
  variant,
  onClose,
  onPresence,
}: {
  variant: CopilotWorkspaceVariant;
  onClose?: () => void;
  onPresence?: (state: MascotPresence) => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const entityId = useApp(s => s.activeEntityId);
  const wallet = useWallet(entityId);

  const threads = useCopilotStore(s => s.threads);
  const activeThreadId = useCopilotStore(s => s.activeThreadId);
  const shareContext = useCopilotStore(s => s.shareContext);
  const setShareContext = useCopilotStore(s => s.setShareContext);
  const provider = useCopilotStore(s => s.provider);
  const model = useCopilotStore(s => s.model);
  const setModel = useCopilotStore(s => s.setModel);
  const streaming = useCopilotStore(s => s.streaming);
  const setStreaming = useCopilotStore(s => s.setStreaming);
  const setMode = useCopilotStore(s => s.setMode);
  const setReturnTo = useCopilotStore(s => s.setReturnTo);
  const returnTo = useCopilotStore(s => s.returnTo);
  const createThread = useCopilotStore(s => s.createThread);
  const selectThread = useCopilotStore(s => s.selectThread);
  const deleteThread = useCopilotStore(s => s.deleteThread);
  const appendMessage = useCopilotStore(s => s.appendMessage);
  const updateMessage = useCopilotStore(s => s.updateMessage);

  const rawPath = location.pathname === '/copilot' ? (returnTo || '/') : location.pathname;
  const effectivePath = rawPath.split(/[?#]/)[0] || '/';
  const publicPathname = useHref(effectivePath).replace(/\/0x[0-9a-f]{40,64}(?=\/|$)/gi, '/:id');

  const [draft, setDraft] = useState('');
  const [online, setOnline] = useState(isOnlineNow);
  const [models, setModels] = useState<readonly CopilotModelOption[]>([]);
  const [checking, setChecking] = useState(true);
  const [catalogError, setCatalogError] = useState('');
  const [catalogRetryKey, setCatalogRetryKey] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);

  const thread = useMemo(
    () => threads.find(t => t.id === activeThreadId) ?? threads[0] ?? null,
    [threads, activeThreadId],
  );

  const origin = siteOrigin();
  const hostLabel = formatCopilotHost(provider, origin);
  const showLocalAiHint = provider.kind === 'xln-default' && isLoopbackUrl(origin);

  const pendingJBatch = useMemo(() => {
    const state = wallet.frame?.activeEntity?.core?.jBatchState;
    return buildPendingBatchState(state).mode !== null || (state?.recoveryBatches?.length ?? 0) > 0;
  }, [wallet.frame?.activeEntity?.core?.jBatchState]);

  const suggestions = useMemo<readonly PromptSuggestion[]>(() => {
    const docs = suggestedXlnGuideQuestions(publicPathname);
    if (shareContext) {
      return [
        ...docs.slice(0, 2).map(text => ({ text, scope: 'Docs' as const })),
        { text: BALANCE_PROMPT, scope: 'Wallet' },
        { text: pendingJBatch ? BATCH_PROMPT : DISPUTE_PROMPT, scope: 'Wallet' },
      ];
    }
    return [
      ...docs.slice(0, 3).map(text => ({ text, scope: 'Docs' as const })),
      { text: BALANCE_PROMPT, scope: 'Wallet' },
    ];
  }, [publicPathname, shareContext, pendingJBatch]);

  const contextPreview = useMemo(() => {
    if (!shareContext) return '';
    try {
      return serializeCopilotContext(buildCopilotLiveContext({ pathname: effectivePath, wallet }));
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  }, [shareContext, effectivePath, wallet]);

  useEffect(() => {
    const onOnline = (): void => {
      setOnline(true);
      setCatalogRetryKey(v => v + 1);
    };
    const onOffline = (): void => {
      setOnline(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!online) {
      setChecking(false);
      setModels([]);
      setCatalogError('');
      return;
    }
    const controller = new AbortController();
    setChecking(true);
    setCatalogError('');
    void listCopilotModels(provider, controller.signal)
      .then(catalog => {
        if (controller.signal.aborted) return;
        setModels(catalog.models);
        const current = useCopilotStore.getState().model;
        if (!current || !catalog.models.some(m => m.id === current)) {
          setModel(catalog.defaultModel);
        }
        setCatalogError('');
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        if (cause instanceof CopilotError && cause.code === 'ABORTED') return;
        setModels([]);
        setCatalogError(cause instanceof Error ? cause.message : UNAVAILABLE_COPY);
      })
      .finally(() => {
        if (!controller.signal.aborted) setChecking(false);
      });
    return () => controller.abort();
  }, [online, provider, catalogRetryKey, setModel]);

  const unavailable = online && !checking && (catalogError.length > 0 || models.length === 0);
  const sendDisabled = !online || checking || unavailable;

  useEffect(() => {
    const nextPresence: MascotPresence = !online || unavailable
      ? 'offline'
      : streaming
        ? 'thinking'
        : checking
          ? 'idle'
          : 'ready';
    onPresence?.(nextPresence);
  }, [online, unavailable, streaming, checking, onPresence]);

  useEffect(() => {
    if (variant === 'popover') {
      const id = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(id);
    }
    return undefined;
  }, [variant]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [thread?.messages.length, thread?.messages[thread.messages.length - 1]?.content, streaming]);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  }, []);

  const send = async (textOverride?: string, options?: Readonly<{ forceDocs?: boolean }>): Promise<void> => {
    const text = (textOverride ?? draft).trim();
    if (!thread || !text || streaming || sendDisabled) return;
    const useLiveContext = shareContext && !options?.forceDocs;
    setDraft('');
    stickToBottomRef.current = true;

    const priorMessages = thread.messages;
    appendMessage(thread.id, { role: 'user', content: text, ...(useLiveContext ? { live: true } : {}) });
    const assistantId = appendMessage(thread.id, { role: 'assistant', content: '', ...(useLiveContext ? { live: true } : {}) });

    const controller = new AbortController();
    activeStreamController = controller;
    activeStreamMessageId = assistantId;
    setStreaming(true);

    let acc = '';
    try {
      let messages: XlnAssistantMessage[];
      if (useLiveContext) {
        const contextJson = serializeCopilotContext(
          buildCopilotLiveContext({ pathname: effectivePath, wallet }),
        );
        const history = buildCopilotHistory(priorMessages, true, 12);
        messages = [
          { role: 'system', content: buildCopilotSystemPrompt(contextJson) },
          ...history,
          { role: 'user', content: text },
        ];
      } else {
        const history = buildCopilotHistory(priorMessages, false, 10);
        messages = await buildXlnGuideMessages({
          query: text,
          pathname: publicPathname,
          history,
          signal: controller.signal,
        });
      }

      await streamCopilotReply({
        provider,
        model: model || models[0]?.id || '',
        messages,
        signal: controller.signal,
        onDelta: chunk => {
          acc += chunk;
          updateMessage(thread.id, assistantId, { content: acc });
        },
      });
    } catch (cause) {
      if (
        (cause instanceof CopilotError && cause.code === 'ABORTED') ||
        (cause instanceof DOMException && cause.name === 'AbortError') ||
        controller.signal.aborted
      ) {
        updateMessage(thread.id, assistantId, { content: acc, error: 'Stopped.' });
      } else if (cause instanceof CopilotError && cause.code === 'STREAM_INTERRUPTED') {
        updateMessage(thread.id, assistantId, { content: acc, error: 'The answer was cut off.' });
      } else {
        const message =
          cause instanceof CopilotError && cause.code === 'OFFLINE'
            ? OFFLINE_COPY
            : cause instanceof Error
              ? cause.message
              : UNAVAILABLE_COPY;
        updateMessage(thread.id, assistantId, { content: acc, error: message });
      }
    } finally {
      if (activeStreamController === controller) {
        activeStreamController = null;
        activeStreamMessageId = null;
        setStreaming(false);
      }
    }
  };

  const handleClosePopover = (): void => {
    abortCopilotStream();
    onClose?.();
  };

  const dockFromPopover = (): void => {
    setMode('docked');
  };

  const foldToSide = (): void => {
    setMode('docked');
    navigate(returnTo || '/');
  };

  const expandToFull = (): void => {
    setReturnTo(`${location.pathname}${location.search}${location.hash}`);
    setMode('full');
    navigate('/copilot');
  };

  const retryCatalog = (): void => {
    setCatalogRetryKey(v => v + 1);
  };

  if (!thread) return null;

  const threadPicker = (
    <Picker
      compact
      className="copilot-select"
      label="Conversations"
      value={thread.id}
      onChange={id => selectThread(String(id))}
      choices={threads.map(item => ({ id: item.id, mark: null, name: item.title }))}
      foot={close => (
        <button
          type="button"
          className="btn quiet"
          onClick={() => {
            close();
            deleteThread(thread.id);
          }}
        >
          Delete this chat
        </button>
      )}
    />
  );

  const modelChoices = models.map(item => ({ id: item.id, mark: null, name: item.name }));

  return (
    <section
      className="copilot-shell"
      data-variant={variant}
      data-testid={variant === 'popover' ? 'xln-mascot-chat' : `copilot-workspace-${variant}`}
      aria-label="xln assistant"
      onKeyDown={event => {
        if (variant !== 'popover' || event.key !== 'Escape') return;
        if (event.target instanceof Element && event.target.closest('.picker-panel')) return;
        event.preventDefault();
        handleClosePopover();
      }}
    >
      <header className="copilot-head">
        {variant === 'full' ? (
          <>
            <span className="copilot-title">{thread.title}</span>
            <div className="copilot-thread-pick">{threadPicker}</div>
          </>
        ) : (
          <div>{threadPicker}</div>
        )}
        <button
          type="button"
          className="icon-btn"
          title="New conversation"
          aria-label="New conversation"
          onClick={() => createThread()}
        >
          <Plus size={16} />
        </button>
        {variant === 'popover' ? (
          <button
            type="button"
            className="icon-btn"
            title="Dock to side"
            aria-label="Dock to side"
            data-testid="copilot-dock-btn"
            onClick={dockFromPopover}
          >
            <PanelRight size={16} />
          </button>
        ) : null}
        {variant === 'full' ? (
          <button
            type="button"
            className="icon-btn"
            title="Fold to side"
            aria-label="Fold to side"
            data-testid="copilot-fold"
            onClick={foldToSide}
          >
            <Minimize2 size={16} />
          </button>
        ) : (
          <button
            type="button"
            className="icon-btn"
            title="Expand to full page"
            aria-label="Expand to full page"
            data-testid="copilot-expand"
            onClick={expandToFull}
          >
            <Maximize2 size={16} />
          </button>
        )}
        {variant !== 'full' ? (
          <button
            type="button"
            className="icon-btn"
            title="Close Copilot"
            aria-label="Close xln assistant"
            data-testid={variant === 'popover' ? 'xln-mascot-close' : 'copilot-close'}
            onClick={() => (variant === 'popover' ? handleClosePopover() : setMode('closed'))}
          >
            <X size={16} />
          </button>
        ) : null}
      </header>

      {showSettings ? <ProviderSettings onDone={() => setShowSettings(false)} /> : null}

      <div className="copilot-log" ref={scrollRef} onScroll={handleScroll} aria-live="polite">
        {thread.messages.length === 0 ? (
          <div className="copilot-empty">
            <p>Ask about this screen or your wallet.</p>
            {suggestions.map(item => (
              <button
                key={item.text}
                type="button"
                className="copilot-prompt"
                disabled={sendDisabled && (item.scope === 'Docs' || shareContext)}
                onClick={() => {
                  if (item.scope === 'Wallet' && !shareContext) {
                    setShareContext(true);
                    setDraft(item.text);
                    inputRef.current?.focus();
                    return;
                  }
                  void send(item.text, { forceDocs: item.scope === 'Docs' });
                }}
              >
                <span>{item.text}</span>
                <small>{item.scope}</small>
              </button>
            ))}
          </div>
        ) : (
          thread.messages.map((msg, index) => {
            const isLast = index === thread.messages.length - 1;
            const isStreamingThis =
              streaming &&
              msg.role === 'assistant' &&
              (activeStreamMessageId ? msg.id === activeStreamMessageId : isLast);
            const parsed =
              msg.role === 'assistant'
                ? parseCopilotReply(msg.content, { streaming: isStreamingThis || Boolean(msg.error) })
                : null;
            const prevUser = index > 0 ? thread.messages[index - 1] : null;
            const canRetry =
              isLast &&
              !streaming &&
              Boolean(msg.error) &&
              prevUser?.role === 'user';
            return (
              <article
                key={msg.id}
                className={`copilot-msg ${msg.role}`}
                data-streaming={isStreamingThis ? '' : undefined}
              >
                <span className="copilot-sr">{msg.role === 'user' ? 'You' : 'Copilot'}</span>
                {msg.role === 'assistant' ? (
                  parsed && parsed.text ? (
                    <div
                      className="copilot-prose"
                      dangerouslySetInnerHTML={{
                        __html: renderCopilotMarkdown(parsed.text, isStreamingThis),
                      }}
                    />
                  ) : isStreamingThis ? (
                    <span className="copilot-wait">Thinking…</span>
                  ) : null
                ) : (
                  <div>{msg.content}</div>
                )}
                {parsed && parsed.actions.length > 0 ? <ActionCards actions={parsed.actions} /> : null}
                {msg.error ? (
                  <div className="copilot-notice" role="status">
                    <span>{msg.error}</span>
                    {canRetry && prevUser ? (
                      <button
                        type="button"
                        className="btn"
                        disabled={sendDisabled}
                        onClick={() => void send(prevUser.content, { forceDocs: !msg.live })}
                      >
                        Try again
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })
        )}
      </div>

      {!online ? (
        <div className="copilot-notice" role="status">
          <span>{OFFLINE_COPY}</span>
        </div>
      ) : unavailable ? (
        <div className="copilot-notice" role="status">
          <div>
            <div>{UNAVAILABLE_COPY}</div>
            {showLocalAiHint ? (
              <div className="note">
                Start the xln AI service on this computer. <a href="/ai">Open AI setup</a>
              </div>
            ) : provider.kind !== 'xln-default' && catalogError && catalogError !== UNAVAILABLE_COPY ? (
              <div className="note">{catalogError}</div>
            ) : null}
          </div>
          <button type="button" className="btn" onClick={retryCatalog}>
            Try again
          </button>
        </div>
      ) : null}

      <form
        className="copilot-composer"
        onSubmit={event => {
          event.preventDefault();
          void send();
        }}
      >
        <div className="copilot-box">
          <textarea
            ref={inputRef}
            placeholder="Ask about this screen or your wallet…"
            value={draft}
            maxLength={2000}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void send();
              }
            }}
            data-testid={variant === 'popover' ? 'xln-mascot-input' : 'copilot-input'}
          />
          <div className="copilot-composer-row">
            <Picker
              compact
              className="copilot-select"
              label="Model"
              testId="guide-model"
              value={model || null}
              disabled={streaming}
              placeholder={checking ? 'Connecting…' : 'Model'}
              onChange={id => setModel(String(id))}
              choices={modelChoices}
              foot={close => (
                <button
                  type="button"
                  className="btn quiet"
                  onClick={() => {
                    close();
                    setShowSettings(true);
                  }}
                >
                  Provider settings
                </button>
              )}
            />
            {streaming ? (
              <button
                type="button"
                className="copilot-send"
                data-stop=""
                aria-label="Stop response"
                onClick={abortCopilotStream}
              >
                <Square size={14} />
              </button>
            ) : (
              <button
                type="submit"
                className="copilot-send"
                aria-label="Send question"
                disabled={!draft.trim() || sendDisabled}
                data-testid={variant === 'popover' ? 'xln-mascot-submit' : 'copilot-send'}
              >
                <Send size={14} />
              </button>
            )}
          </div>
        </div>
      </form>

      <footer className="copilot-foot">
        <label>
          <input
            type="checkbox"
            checked={shareContext}
            onChange={event => setShareContext(event.target.checked)}
          />
          <span>Share wallet context</span>
        </label>
        <span>
          {shareContext
            ? `Sends this screen, balances and Account names to ${hostLabel}. Never keys.`
            : `Public docs only. Your question goes to ${hostLabel}, without wallet data.`}
        </span>
        {shareContext ? (
          <button type="button" onClick={() => setShowContext(v => !v)}>
            {showContext ? 'Hide data' : 'View data'}
          </button>
        ) : null}
      </footer>

      {showContext && shareContext ? (
        <pre className="copilot-json">{contextPreview || 'Context sharing is off.'}</pre>
      ) : null}
    </section>
  );
}
