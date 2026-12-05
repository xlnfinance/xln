import { Icon } from './Icons';
import { ShellSwitcher } from './ShellSwitcher';
import { useApp, type VaultMeta } from '../runtime/store';

type Props = {
  onMode: (mode: 'create' | 'import' | 'remote') => void;
  onUnlock: (vault: VaultMeta) => void;
  onLearn: () => void;
  testNetwork: boolean;
};

const identity = (vault: VaultMeta) => `${vault.name} · ${vault.id.slice(-8)}`;

export function GateWelcome({ onMode, onUnlock, onLearn, testNetwork }: Props) {
  const vaults = useApp(s => s.vaults).filter(vault => vault.kind !== 'sandbox');
  const activeId = useApp(s => s.activeVaultId);
  const removeVault = useApp(s => s.removeVault);
  const selected = vaults.find(vault => vault.id === activeId) ?? vaults[0];
  const others = vaults.filter(vault => vault.id !== selected?.id);
  const selectedIsTest = selected?.kind === 'test';
  return (
    <div className="gate-cards gate-welcome fade-in">
      {selected && (
        <section className="gate-resume">
          <p className="caps muted">Your saved wallet</p>
          <h2>{selected.name}</h2>
          <p className="muted mono" title={selected.id}>
            Wallet · {selected.id.slice(-8)}
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn primary" onClick={() => onUnlock(selected)}>
              Continue <Icon name="arrow" size={16} />
            </button>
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
          {others.length > 0 && (
            <details className="gate-other-wallets">
              <summary>Choose another wallet ({others.length})</summary>
              {others.map(vault => (
                <button key={vault.id} type="button" className="gate-wallet-row" onClick={() => onUnlock(vault)}>
                  <span>{identity(vault)}</span>
                  <Icon name="chevronRight" size={16} />
                </button>
              ))}
            </details>
          )}
        </section>
      )}
      {testNetwork && (
      <section className="gate-start">
        {!selected && (
          <>
              <h2>Demo Runtime</h2>
              <p className="muted">Spin up a fresh isolated throwaway runtime with an auto-assigned name.</p>
          </>
        )}
          <button type="button" className={`btn ${selected ? 'quiet' : 'primary'}`} onClick={onLearn} data-testid="gate-learn">
            Create Demo Runtime
          <Icon name="arrow" size={16} />
        </button>
          <p className="note">Fresh ephemeral keys · auto-named runtime · test funds only.</p>
      </section>
      )}
      <div className="gate-or" aria-hidden>
        <span>or</span>
      </div>
      <div className="gate-entry-actions">
        <button type="button" className="gate-entry-action" onClick={() => onMode('create')}>
          <Icon name="plus" size={18} />
          <span>
            <strong>Create a wallet</strong>
            <small>Use a name and passphrase</small>
          </span>
        </button>
        <button type="button" className="gate-entry-action" onClick={() => onMode('import')}>
          <Icon name="receive" size={18} />
          <span>
            <strong>Restore a wallet</strong>
            <small>Import a phrase · 12 or 24 words</small>
          </span>
        </button>
      </div>
      <details className="gate-advanced">
        <summary>Advanced connection</summary>
        <button type="button" className="btn quiet" onClick={() => onMode('remote')}>
          Connect a remote runtime
        </button>
      </details>
      <div className="gate-shell-foot">
        <span className="note">Shared browser runtime</span>
        <ShellSwitcher current="react" compact />
      </div>
    </div>
  );
}
