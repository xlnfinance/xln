import { hubDirectoryLabel } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { Icon } from './Icons';
import { ShellSwitcher } from './ShellSwitcher';
import { useApp, type VaultMeta } from '../runtime/store';
import { hashToAvatar } from '@xln/core/presentation/identity-display';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { opensWithoutPassword, type StackHub } from '../runtime/hosted';

type Props = {
  onMode: (mode: 'create' | 'import' | 'remote') => void;
  onUnlock: (vault: VaultMeta) => void;
  onLearn: () => void;
  testNetwork: boolean;
  testHubs: StackHub[];
  testHubId: string;
  onTestHub: (id: string) => void;
};

const identity = (vault: VaultMeta) => `${vault.name} · ${vault.id.slice(-8)}`;

export function GateWelcome({ onMode, onUnlock, onLearn, testNetwork, testHubs, testHubId, onTestHub }: Props) {
  const vaults = useApp(s => s.vaults).filter(vault => vault.kind !== 'sandbox');
  const activeId = useApp(s => s.activeVaultId);
  const removeVault = useApp(s => s.removeVault);
  const selected = vaults.find(vault => vault.id === activeId) ?? vaults[0];
  const chosenHub = testHubs.find(hub => hub.entityId === testHubId);
  const others = vaults.filter(vault => vault.id !== selected?.id);
  const selectedIsTest = selected?.kind === 'test';
  return (
    <div className="gate-cards gate-welcome fade-in">
      {selected && isInactiveTabStandby() ? (
        <p className="note" role="status" data-testid="gate-taken-over">
          Signed out because this wallet was opened in another tab. Press Continue to use it here.
        </p>
      ) : null}
      {selected && (
        <section className="gate-resume">
          <div className="gate-resume-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              <img
                src={hashToAvatar(selected.id, 40)}
                alt=""
                width={40}
                height={40}
                style={{ borderRadius: 10, flexShrink: 0 }}
              />
              <div className="gate-resume-meta">
                <p className="caps muted">{opensWithoutPassword(selected) ? 'Demo · opens without a password' : 'Saved wallet'}</p>
                <h2>{selected.name}</h2>
                <p className="muted mono" title={selected.id}>
                  Wallet · {selected.id.slice(-8)}
                </p>
              </div>
            </div>
            {selectedIsTest && (
              <button
                type="button"
                className="btn quiet"
                onClick={() => void removeVault(selected.id)}
                data-testid="gate-discard-test"
              >
                Discard
              </button>
            )}
          </div>
          <div className="gate-resume-actions">
            <button type="button" className="btn primary" onClick={() => onUnlock(selected)}>
              Continue <Icon name="arrow" size={16} />
            </button>
          </div>
          {others.length > 0 && (
            <details className="gate-other-wallets">
              <summary>Choose another wallet ({others.length})</summary>
              {others.map(vault => (
                <button key={vault.id} type="button" className="gate-wallet-row" onClick={() => onUnlock(vault)}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <img
                      src={hashToAvatar(vault.id, 22)}
                      alt=""
                      width={22}
                      height={22}
                      style={{ borderRadius: 5, flexShrink: 0 }}
                    />
                    <span>{identity(vault)}</span>
                  </span>
                  <Icon name="chevronRight" size={16} />
                </button>
              ))}
            </details>
          )}
        </section>
      )}
      {/* Owner decision: keep the password-free test wallet first on testnets until mainnet launches. */}
      {testNetwork && (
        <section className="gate-start">
          <button
            type="button"
            className={`btn ${selected ? 'ghost' : 'primary'}`}
            onClick={onLearn}
            data-testid="gate-learn"
            aria-describedby="demo-description"
          >
            Open test wallet
            <Icon name="arrow" size={16} />
          </button>
          <small className="muted" id="demo-description">Password-free demo on this device. Test funds only.</small>
        </section>
      )}
      <div className="gate-entry-actions">
        <button type="button" className="gate-entry-action" onClick={() => onMode('create')}>
          <span className="gate-entry-icon">
            <Icon name="plus" size={17} />
          </span>
          <span>
            <strong>Create a wallet</strong>
            <small>Name &amp; passphrase</small>
          </span>
        </button>
        <button type="button" className="gate-entry-action" onClick={() => onMode('import')}>
          <span className="gate-entry-icon">
            <Icon name="receive" size={17} />
          </span>
          <span>
            <strong>Restore a wallet</strong>
            <small>12 or 24-word phrase</small>
          </span>
        </button>
      </div>
      <details className="disclosure" data-testid="gate-advanced">
        <summary>Advanced options</summary>
        {testNetwork && testHubs.length > 1 && (
          <label className="field">
            <span className="field-label">First hub for a new test account</span>
            <select className="input" data-testid="gate-first-hub" value={testHubId} onChange={event => onTestHub(event.target.value)}>
              <option value="">Automatic</option>
              {testHubs.map(hub => (
                <option key={hub.entityId} value={hub.entityId} disabled={!hub.online}>
                  {hub.name} · {hub.entityId.slice(-8)}{!hub.online ? ' · offline' : hub.routing?.recommended ? ' · recommended' : ''}
                </option>
              ))}
            </select>
            {chosenHub && <small data-testid="gate-hub-reach">{hubDirectoryLabel(chosenHub)}</small>}
          </label>
        )}
        <div className="gate-shell-foot">
          <button type="button" className="btn quiet" onClick={() => onMode('remote')}>
            Connect a remote runtime
          </button>
          <ShellSwitcher compact />
        </div>
      </details>
    </div>
  );
}
