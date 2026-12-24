import { Networks } from '../components/Networks';
import { PageHead } from '../components/PageHead';
import { CopyId } from '../components/CopyId';
import { Icon } from '../components/Icons';
import { Appearance, TutorialSettings } from '../components/settings/Appearance';
import { BalanceSettings } from '../components/settings/BalanceSettings';
import { Part } from '../components/settings/Part';
import { Profile } from '../components/settings/Profile';
import { ForgetVault, Vault } from '../components/settings/Vault';
import { LockButton } from '../components/settings/LockButton';
import { LoadNewerState } from '../components/NewerState';
import { ExtensionSettings } from '../components/settings/ExtensionSettings';
import { Consensus } from '../components/settings/Consensus';
import { StackManager } from '../components/settings/StackManager';
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { peekXLN } from '../runtime/xln-loader';
import { getAdapter, getEmbeddedEnv } from '../runtime/adapter';
import { getExtension } from '../runtime/extension';
import { useApp } from '../runtime/store';

const TOOLS = [['/desk', 'Trading desk'], ['/inspector', 'Inspector'], ['/manage/clauses', 'Clause lab']] as const;

export function SettingsScreen() {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const proMode = useApp(s => s.proMode);
  const section = hash === '#appearance' || hash === '#consensus' ? hash.slice(1) : 'general';
  const height = useApp(s => s.height);
  const adapter = getAdapter();
  const [diagnostics, setDiagnostics] = useState('');
  const inspect = () => {
    const env = getEmbeddedEnv();
    if (!env) return setDiagnostics('No local runtime');
    const infra = env.infrastructure;
    const p2p = peekXLN()?.getP2P(env);
    setDiagnostics(
      JSON.stringify(
        {
          height: env.state.height,
          phase: infra?.lifecyclePhase,
          loopActive: infra?.loopActive,
          halted: infra?.halted,
          fatal: infra?.fatalDebugPayload?.message,
          lastFailure: useApp.getState().lastFailure || undefined,
          paused: infra?.persistencePaused,
          quiescing: infra?.persistenceQuiescing,
          inputsReady: infra?.entityInputsReady,
          peers: p2p?.getDirectPeerState(),
          queues: p2p?.getQueueState(),
          accounts: [...env.state.eReplicas.values()].flatMap(entity =>
            [...entity.state.accounts].map(([id, account]) => ({
              owner: entity.entityId,
              peer: id,
              height: account.currentHeight,
              pending: account.pendingFrame?.height,
              mempool: account.mempool.length,
            })),
          ),
        },
        null,
        2,
      ),
    );
  };
  return (
    <div className="screen fade-in">
      <PageHead title="Settings" actions={<LockButton />} />
      <div className="ledger-filters settings-sections" role="group" aria-label="Settings sections">
        {['General', 'Appearance', 'Consensus'].map(label => {
          const id = label.toLowerCase();
          return (
            <button
              key={id}
              type="button"
              data-testid={`settings-${id}-tab`}
              aria-pressed={section === id}
              onClick={() => navigate({ hash: id === 'general' ? '' : '#' + id }, { replace: true })}
            >
              {label}
            </button>
          );
        })}
        {proMode && (
          <button type="button" data-testid="settings-inspector-tab" onClick={() => navigate('/inspector')}>
            Inspector
          </button>
        )}
      </div>
      {section === 'consensus' ? (
        <Consensus />
      ) : section === 'appearance' ? (
        <div className="parts appearance-options">
          <Appearance />
          <BalanceSettings />
        </div>
      ) : (
        <div className="parts">
          <Part title="Profile" note="What others see when they pay you."><Profile /></Part>
          <Part title="Networks" note="Where this wallet can work.">
            <Networks />
            <StackManager />
          </Part>
          <Part title="This wallet">
            <Vault />
            <LoadNewerState />
            <div className="setting">
              <div className="t">Where the wallet runs</div>
              <span className="muted">{adapter ? (adapter.mode === 'remote' ? 'on another machine' : getExtension() ? 'in the Chrome extension' : 'in this browser') : '—'}</span>
            </div>
            <div className="setting">
              <div className="t">Newest state</div>
              <span className="mono muted">#{height.toLocaleString('en-US')}</span>
            </div>
            <div className="setting stacked">
              <div className="t">Runtime ID</div>
              <CopyId value={adapter ? adapter.runtimeId : ''} label="Runtime ID" full />
            </div>
            <details>
              <summary>Connection diagnostics</summary>
              <button type="button" className="btn sm" onClick={inspect}>
                Show the state of the connection
              </button>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{diagnostics}</pre>
            </details>
          </Part>
          <ExtensionSettings />
          <Part title="Tutorial"><TutorialSettings /></Part>
          <Part title="Tools" note="For experts.">
            {TOOLS.map(([to, label]) => (
              <Link key={to} to={to} className="setting">
                <span className="t">{label}</span>
                <Icon name="chevronRight" size={16} />
              </Link>
            ))}
          </Part>
          <ForgetVault />
        </div>
      )}
    </div>
  );
}
