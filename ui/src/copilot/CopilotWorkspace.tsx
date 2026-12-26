import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Maximize2, Minimize2, Plus, Send, Settings2, Square, X } from 'lucide-react';
import type { XlnAssistantMessage } from '@xln/frontend/lib/ai/xln-assistant-client';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { buildCopilotLiveContext, serializeCopilotContext } from './context';
import { CopilotError, listCopilotModels, streamCopilotReply, type CopilotModelOption } from './providers';
import { ProviderSettings } from './ProviderSettings';
import { ActionCards } from './ActionCards';
import { buildCopilotSystemPrompt, parseCopilotReply } from './protocol';
import { useCopilotStore } from './store';
import './copilot.css';

export const COPILOT_QUICK_PROMPTS = [
  'Summarize my collateralized vs unsecured balances and any risk.',
  'Point to the best place on this page to send a payment.',
  'Explain what is currently waiting in my J-batch.',
  'Walk me through checking my dispute protection.',
] as const;

export function CopilotWorkspace({ variant }: { variant: 'full' | 'docked' }) {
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
  const appendMessage = useCopilotStore(s => s.appendMessage);
  const updateMessage = useCopilotStore(s => s.updateMessage);

  const [draft, setDraft] = useState('');
  const [models, setModels] = useState<readonly CopilotModelOption[]>([]);
  const [catalogError, setCatalogError] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const thread = useMemo(
    () => threads.find(t => t.id === activeThreadId) ?? threads[0]!,
    [threads, activeThreadId],
  );

  const contextPreview = useMemo(() => {
    if (!shareContext) return '';
    try {
      return serializeCopilotContext(
        buildCopilotLiveContext({ pathname: location.pathname, wallet }),
      );
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  }, [shareContext, location.pathname, wallet]);

  useEffect(() => {
    const controller = new AbortController();
    setCatalogError('');
    void listCopilotModels(provider, controller.signal)
      .then(catalog => {
        setModels(catalog.models);
        if (!useCopilotStore.getState().model || !catalog.models.some(m => m.id === useCopilotStore.getState().model)) {
          setModel(catalog.defaultModel);
        }
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        setCatalogError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [provider, setModel]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.messages.length, streaming]);

  const stop = (): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
  };

  const send = async (textOverride?: string): Promise<void> => {
    const text = (textOverride ?? draft).trim();
    if (!text || streaming) return;
    setDraft('');

    let contextJson = '';
    if (shareContext) {
      contextJson = serializeCopilotContext(
        buildCopilotLiveContext({ pathname: location.pathname, wallet }),
      );
    }

    appendMessage(thread.id, { role: 'user', content: text, ...(contextJson ? { contextJson } : {}) });
    const assistantId = appendMessage(thread.id, { role: 'assistant', content: '' });

    const history: XlnAssistantMessage[] = thread.messages
      .slice(-12)
      .filter(m => !m.error && m.content.trim().length > 0)
      .map(m => ({ role: m.role, content: m.content }));
    const messages: XlnAssistantMessage[] = [
      { role: 'system', content: buildCopilotSystemPrompt(contextJson || undefined) },
      ...history,
      { role: 'user', content: text },
    ];

    const controller = new AbortController();
    abortRef.current = controller;
    setStreaming(true);
    let acc = '';
    try {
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
      if (cause instanceof CopilotError && cause.code === 'ABORTED') {
        updateMessage(thread.id, assistantId, { content: acc || '(stopped)' });
      } else {
        const message = cause instanceof Error ? cause.message : String(cause);
        updateMessage(thread.id, assistantId, { content: acc, error: message });
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStreaming(false);
    }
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

  return (
    <div className="copilot-shell" data-testid={`copilot-workspace-${variant}`}>
      <header className="copilot-header">
        <div className="copilot-header-title">
          <span>AI Treasury Copilot</span>
        </div>
        <div className="copilot-header-actions">
          <button
            type="button"
            className="btn sm ghost"
            title="New conversation"
            aria-label="New conversation"
            onClick={() => createThread()}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="btn sm ghost"
            title="Provider settings"
            aria-label="Provider settings"
            onClick={() => setShowSettings(v => !v)}
          >
            <Settings2 size={14} />
          </button>
          {variant === 'full' ? (
            <button
              type="button"
              className="btn sm ghost"
              title="Fold to side"
              aria-label="Fold to side"
              data-testid="copilot-fold"
              onClick={foldToSide}
            >
              <Minimize2 size={14} />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn sm ghost"
                title="Expand to full page"
                aria-label="Expand to full page"
                data-testid="copilot-expand"
                onClick={expandToFull}
              >
                <Maximize2 size={14} />
              </button>
              <button
                type="button"
                className="btn sm ghost"
                title="Close Copilot"
                aria-label="Close Copilot"
                data-testid="copilot-close"
                onClick={() => setMode('closed')}
              >
                <X size={14} />
              </button>
            </>
          )}
        </div>
      </header>

      {showSettings ? <ProviderSettings onDone={() => setShowSettings(false)} /> : null}

      <div className="copilot-context-bar">
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={shareContext}
            onChange={event => setShareContext(event.target.checked)}
          />
          <span>Share read-only page context</span>
        </label>
        <button
          type="button"
          className="btn sm ghost"
          style={{ padding: '2px 6px', fontSize: 11 }}
          onClick={() => setShowContext(v => !v)}
        >
          {showContext ? 'Hide JSON' : 'Inspect'}
        </button>
      </div>

      {showContext ? (
        <pre className="inspector-pre" style={{ margin: 8, maxHeight: 150, overflow: 'auto', fontSize: 10 }}>
          {contextPreview || 'Context sharing is off.'}
        </pre>
      ) : null}

      <div className="copilot-transcript" ref={scrollRef}>
        {catalogError ? <p role="alert" className="note issue">{catalogError}</p> : null}
        {thread.messages.length === 0 ? (
          <div className="copilot-empty">
            <p className="note">
              Ask about your Entity, Account safety, pending J-batches, or how to navigate this page. Read-only: you always review and sign.
            </p>
            {COPILOT_QUICK_PROMPTS.map(prompt => (
              <button
                key={prompt}
                type="button"
                className="copilot-prompt-btn"
                onClick={() => void send(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : (
          thread.messages.map(msg => {
            const parsed = msg.role === 'assistant' ? parseCopilotReply(msg.content) : null;
            return (
              <div key={msg.id} className={`copilot-msg ${msg.role}`}>
                <div className="copilot-msg-role">{msg.role === 'user' ? 'You' : 'Copilot'}</div>
                <div>{(parsed ? parsed.text : msg.content) || (streaming && msg.role === 'assistant' ? 'Thinking…' : '')}</div>
                {parsed && parsed.actions.length > 0 ? <ActionCards actions={parsed.actions} /> : null}
                {msg.error ? <p role="alert" className="note issue" style={{ marginTop: 6 }}>{msg.error}</p> : null}
              </div>
            );
          })
        )}
      </div>

      <form
        className="copilot-composer"
        onSubmit={event => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          placeholder="Ask Copilot or describe what you want to do… (⌘J folds/opens)"
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
          data-testid="copilot-input"
        />
        <div className="copilot-composer-row">
          {models.length > 0 ? (
            <select
              className="input"
              style={{ width: 'auto', maxWidth: 190, fontSize: 11, padding: '4px 6px' }}
              value={model}
              onChange={event => setModel(event.target.value)}
              aria-label="Model"
            >
              {models.map(item => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          ) : (
            <span className="faint" style={{ fontSize: 11 }}>{provider.kind}</span>
          )}
          {streaming ? (
            <button type="button" className="btn sm" onClick={stop}>
              <Square size={12} /> Stop
            </button>
          ) : (
            <button type="submit" className="btn sm" disabled={!draft.trim()} data-testid="copilot-send">
              <Send size={12} /> Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
