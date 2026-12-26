import { useState } from 'react';
import { Picker } from '../components/Picker';
import {
  getCopilotApiKey,
  setCopilotApiKey,
  useCopilotStore,
  type CopilotProviderKind,
} from './store';

const isCopilotProviderKind = (value: string): value is CopilotProviderKind =>
  value === 'xln-default' || value === 'openai-compatible' || value === 'anthropic-compatible';

export function ProviderSettings({ onDone }: { onDone: () => void }) {
  const provider = useCopilotStore(s => s.provider);
  const setProvider = useCopilotStore(s => s.setProvider);
  const [kind, setKind] = useState<CopilotProviderKind>(provider.kind);
  const [baseUrl, setBaseUrl] = useState(
    provider.kind === 'xln-default'
      ? (kind === 'anthropic-compatible' ? 'https://api.anthropic.com/v1' : 'http://127.0.0.1:11434/v1')
      : provider.baseUrl,
  );
  const [defaultModel, setDefaultModel] = useState(
    provider.kind === 'xln-default' ? '' : provider.defaultModel,
  );
  const [apiKey, setApiKey] = useState(() => getCopilotApiKey(provider.kind));

  const save = (): void => {
    if (kind === 'xln-default') {
      setProvider({ kind: 'xln-default' });
    } else {
      setCopilotApiKey(kind, apiKey);
      setProvider({ kind, baseUrl: baseUrl.trim(), defaultModel: defaultModel.trim() });
    }
    onDone();
  };

  return (
    <div className="copilot-settings-box" data-testid="copilot-provider-settings">
      <div className="field">
        <span className="caps">Provider</span>
        <Picker
          label="Provider"
          value={kind}
          onChange={val => {
            const next = String(val);
            if (!isCopilotProviderKind(next)) return;
            setKind(next);
            setApiKey(getCopilotApiKey(next));
            if (next === 'anthropic-compatible' && !baseUrl.includes('anthropic')) {
              setBaseUrl('https://api.anthropic.com/v1');
            } else if (next === 'openai-compatible' && baseUrl.includes('anthropic')) {
              setBaseUrl('http://127.0.0.1:11434/v1');
            }
          }}
          choices={[
            { id: 'xln-default', mark: null, name: 'XLN default assistant' },
            { id: 'openai-compatible', mark: null, name: 'OpenAI-compatible / Ollama / LM Studio' },
            { id: 'anthropic-compatible', mark: null, name: 'Anthropic-compatible' },
          ]}
        />
      </div>
      {kind !== 'xln-default' ? (
        <>
          <label className="field">
            <span className="caps">Base URL</span>
            <input
              className="input"
              placeholder="http://127.0.0.1:11434/v1"
              value={baseUrl}
              onChange={event => setBaseUrl(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="caps">Default model</span>
            <input
              className="input"
              placeholder={kind === 'anthropic-compatible' ? 'claude-sonnet-4-5' : 'qwen3-coder:latest'}
              value={defaultModel}
              onChange={event => setDefaultModel(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="caps">API key (session only, never saved to disk)</span>
            <input
              className="input"
              type="password"
              autoComplete="off"
              placeholder="Optional for local endpoints"
              value={apiKey}
              onChange={event => setApiKey(event.target.value)}
            />
          </label>
        </>
      ) : null}
      <div className="copilot-composer-row">
        <button type="button" className="btn quiet" onClick={onDone}>Cancel</button>
        <button type="button" className="btn" onClick={save}>Save</button>
      </div>
    </div>
  );
}
