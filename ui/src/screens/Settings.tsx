import { Networks } from '../components/Networks';
import { PageHead } from '../components/PageHead';
import { CopyId } from '../components/CopyId';
import { Appearance, TutorialSettings } from '../components/settings/Appearance';
import { BalanceSettings, ScalePreview } from '../components/settings/BalanceSettings';
import { Profile } from '../components/settings/Profile';
import { ForgetVault, Vault } from '../components/settings/Vault';
import { LockButton } from '../components/settings/LockButton';
import { LoadNewerState } from '../components/NewerState';
import { Consensus } from '../components/settings/Consensus';
import { StackManager } from '../components/settings/StackManager';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { peekXLN } from '../runtime/xln-loader';
import { getAdapter, getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';

export function SettingsScreen() {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const proMode = useApp(s => s.proMode);
  const section = hash === '#appearance' || hash === '#consensus' ? hash.slice(1) : 'general';
  const height = useApp(s => s.height);
  const usdPerPx = useApp(s => s.usdPerPx);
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
        <div className="two-col">
          <div className="flat-col appearance-options">
            <Appearance />
            <BalanceSettings />
          </div>
          <div className="aside">
            <ScalePreview usdPerPx={usdPerPx} />
          </div>
        </div>
      ) : (
        <div className="two-col">
          <div className="flat-col">
            <div className="card"><Profile /></div>
            <div className="card"><TutorialSettings /></div>
            <div className="card"><Vault /><LoadNewerState /></div>
            <div className="card">
              <div className="sect">
                <h3 className="caps">Network</h3>
              </div>
              <Networks />
              <StackManager />
              <div className="setting">
                <div className="t">Where the wallet runs</div>
                <span className="muted">{adapter ? (adapter.mode === 'remote' ? 'on another machine' : 'in this browser') : '—'}</span>
              </div>
              <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
                <div className="t">Runtime ID</div>
                <CopyId value={adapter ? adapter.runtimeId : ''} label="Runtime ID" full />
              </div>
              <div className="setting">
                <div className="t">Newest state</div>
                <span className="mono muted">#{height.toLocaleString('en-US')}</span>
              </div>

              <details className="disclosure">
                <summary>Connection diagnostics</summary>
                <button type="button" className="btn sm" onClick={inspect}>
                  Show the state of the connection
                </button>
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{diagnostics}</pre>
              </details>
            </div>
            <ForgetVault />
          </div>
        </div>
      )}
    </div>
  );
}
