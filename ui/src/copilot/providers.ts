import { isRecord } from '@xln/core/support/boundary-guards';
import {
  loadXlnAssistantCatalog,
  parseAssistantSseLine,
  streamXlnAssistantReply,
  type XlnAssistantMessage,
} from '@xln/frontend/lib/ai/xln-assistant-client';
import type { CopilotProviderConfig } from './store';
import { getCopilotApiKey } from './store';

export type CopilotModelOption = Readonly<{ id: string; name: string }>;

export type CopilotErrorCode =
  | 'OFFLINE'
  | 'UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'AUTH_FAILED'
  | 'CONTEXT_TOO_LARGE'
  | 'STREAM_INTERRUPTED'
  | 'ABORTED'
  | 'PROVIDER_ERROR';

export class CopilotError extends Error {
  readonly code: CopilotErrorCode;
  readonly retryAfterSec?: number;

  constructor(code: CopilotErrorCode, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'CopilotError';
    this.code = code;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

const normalizeBaseUrl = (raw: string): string => raw.trim().replace(/\/+$/, '');

const mapHttpError = async (response: Response): Promise<CopilotError> => {
  const retryAfter = Number(response.headers.get('retry-after') ?? '');
  const body = await response.text().catch(() => '');
  let detail = body.slice(0, 240);
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed)) {
      if (typeof parsed['message'] === 'string') detail = parsed['message'];
      else if (typeof parsed['error'] === 'string') detail = parsed['error'];
      else if (isRecord(parsed['error']) && typeof parsed['error']['message'] === 'string') {
        detail = parsed['error']['message'];
      }
    }
  } catch {
    // Leave raw slice.
  }
  if (response.status === 401 || response.status === 403) {
    return new CopilotError('AUTH_FAILED', 'Your provider rejected the API key.');
  }
  if (response.status === 413) {
    return new CopilotError('CONTEXT_TOO_LARGE', detail || 'Conversation exceeds provider limit.');
  }
  if (response.status === 429) {
    return new CopilotError(
      'RATE_LIMITED',
      detail || 'Rate limited by provider.',
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
    );
  }
  return new CopilotError('PROVIDER_ERROR', detail || `Provider request failed (${response.status}).`);
};

const readSseStream = async (
  response: Response,
  extractDelta: (data: string) => { content: string; done: boolean },
  onDelta: (chunk: string) => void,
): Promise<string> => {
  if (!response.body) throw new CopilotError('STREAM_INTERRUPTED', 'Provider returned an empty stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let answer = '';
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      const lines = buffer.split(/\r?\n/);
      buffer = chunk.done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const parsed = extractDelta(trimmed.slice(5).trim());
        if (parsed.content) {
          answer += parsed.content;
          onDelta(parsed.content);
        }
        if (parsed.done) {
          done = true;
          break;
        }
      }
      if (chunk.done) break;
    }
  } finally {
    try {
      if (!done) await reader.cancel('COPILOT_STREAM_CLOSED');
    } finally {
      reader.releaseLock();
    }
  }
  return answer;
};

const isAbortError = (cause: unknown): boolean =>
  cause instanceof DOMException && cause.name === 'AbortError';

const isDeviceOffline = (): boolean =>
  typeof navigator !== 'undefined' && navigator.onLine === false;

export const OFFLINE_COPY = 'You are offline. Reconnect before asking the Copilot.';
export const UNAVAILABLE_COPY = 'The Copilot is not available right now. The wallet works without it.';

export async function listCopilotModels(
  provider: CopilotProviderConfig,
  signal?: AbortSignal,
): Promise<{ defaultModel: string; models: readonly CopilotModelOption[] }> {
  if (isDeviceOffline()) {
    throw new CopilotError('OFFLINE', OFFLINE_COPY);
  }
  if (provider.kind === 'xln-default') {
    try {
      const catalog = await loadXlnAssistantCatalog(signal);
      return { defaultModel: catalog.defaultModel, models: catalog.models };
    } catch (cause) {
      if (isAbortError(cause) || signal?.aborted) {
        throw new CopilotError('ABORTED', 'Stopped.');
      }
      throw new CopilotError('UNAVAILABLE', UNAVAILABLE_COPY);
    }
  }
  const base = normalizeBaseUrl(provider.baseUrl);
  if (!base) throw new CopilotError('PROVIDER_ERROR', 'Enter a provider base URL first.');
  const apiKey = getCopilotApiKey(provider.kind);
  const headers: Record<string, string> = {};
  if (provider.kind === 'openai-compatible' && apiKey) {
    headers['authorization'] = `Bearer ${apiKey}`;
  }
  if (provider.kind === 'anthropic-compatible') {
    return {
      defaultModel: provider.defaultModel || 'claude-sonnet-4-5',
      models: [{ id: provider.defaultModel || 'claude-sonnet-4-5', name: provider.defaultModel || 'Claude' }],
    };
  }
  const response = await fetch(`${base}/models`, {
    headers,
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw await mapHttpError(response);
  const payload: unknown = await response.json();
  const data = isRecord(payload) && Array.isArray(payload['data']) ? payload['data'] : [];
  const models = data
    .flatMap(item => (isRecord(item) && typeof item['id'] === 'string' ? [item['id'].trim()] : []))
    .filter(Boolean)
    .map(id => ({ id, name: id }));
  const defaultModel = provider.defaultModel || models[0]?.id || '';
  if (!defaultModel) throw new CopilotError('PROVIDER_ERROR', 'No models reported by endpoint.');
  return { defaultModel, models: models.length > 0 ? models : [{ id: defaultModel, name: defaultModel }] };
}

export async function streamCopilotReply(input: Readonly<{
  provider: CopilotProviderConfig;
  model: string;
  messages: readonly XlnAssistantMessage[];
  onDelta: (chunk: string) => void;
  signal?: AbortSignal;
}>): Promise<string> {
  if (isDeviceOffline()) {
    throw new CopilotError('OFFLINE', OFFLINE_COPY);
  }
  try {
    if (input.provider.kind === 'xln-default') {
      try {
        return await streamXlnAssistantReply({
          model: input.model,
          messages: input.messages,
          onContent: input.onDelta,
          ...(input.signal ? { signal: input.signal } : {}),
        });
      } catch (cause) {
        if (isAbortError(cause) || input.signal?.aborted) {
          throw new CopilotError('ABORTED', 'Stopped.');
        }
        const message = cause instanceof Error ? cause.message : '';
        if (message === 'AI_STREAM_INTERRUPTED' || message === 'AI_STREAM_EVENT_INVALID') {
          throw new CopilotError('STREAM_INTERRUPTED', 'The answer was cut off.');
        }
        throw new CopilotError('UNAVAILABLE', UNAVAILABLE_COPY);
      }
    }

    const base = normalizeBaseUrl(input.provider.baseUrl);
    if (!base) throw new CopilotError('PROVIDER_ERROR', 'Configure a provider base URL in Copilot settings.');
    const apiKey = getCopilotApiKey(input.provider.kind);

    if (input.provider.kind === 'openai-compatible') {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (apiKey) headers['authorization'] = `Bearer ${apiKey}`;
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: input.model || input.provider.defaultModel,
          messages: input.messages,
          stream: true,
        }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!response.ok) throw await mapHttpError(response);
      const answer = await readSseStream(
        response,
        data => {
          if (data === '[DONE]') return { content: '', done: true };
          const parsed: unknown = JSON.parse(data);
          if (!isRecord(parsed)) return { content: '', done: false };
          const choices = parsed['choices'];
          const first = Array.isArray(choices) ? choices[0] : undefined;
          const delta = isRecord(first) ? first['delta'] : undefined;
          const content = isRecord(delta) && typeof delta['content'] === 'string' ? delta['content'] : '';
          return { content, done: false };
        },
        input.onDelta,
      );
      if (!answer.trim()) throw new CopilotError('STREAM_INTERRUPTED', 'Provider returned no text.');
      return answer;
    }

    const system = input.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
    const chat = input.messages
      .filter(m => m.role !== 'system')
      .map(m => ({ role: m.role, content: m.content }));
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    const response = await fetch(`${base}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: input.model || input.provider.defaultModel,
        max_tokens: 1500,
        stream: true,
        ...(system ? { system } : {}),
        messages: chat,
      }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) throw await mapHttpError(response);
    const answer = await readSseStream(
      response,
      data => {
        if (data === '[DONE]') return { content: '', done: true };
        const parsed: unknown = JSON.parse(data);
        if (!isRecord(parsed)) return { content: '', done: false };
        if (parsed['type'] === 'message_stop') return { content: '', done: true };
        const delta = parsed['delta'];
        const text = isRecord(delta) && typeof delta['text'] === 'string' ? delta['text'] : '';
        return {
          content: parsed['type'] === 'content_block_delta' ? text : '',
          done: false,
        };
      },
      input.onDelta,
    );
    if (!answer.trim()) throw new CopilotError('STREAM_INTERRUPTED', 'Provider returned no text.');
    return answer;
  } catch (cause) {
    if (cause instanceof CopilotError) throw cause;
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw new CopilotError('ABORTED', 'Stopped.');
    }
    throw new CopilotError('PROVIDER_ERROR', cause instanceof Error ? cause.message : String(cause));
  }
}

export { parseAssistantSseLine };
