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
          <div className="gate-resume-head">
            <div className="gate-resume-meta">
              <p className="caps muted">Saved runtime</p>
              <h2>{selected.name}</h2>
              <p className="muted mono" title={selected.id}>
                Wallet · {selected.id.slice(-8)}
              </p>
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
          <button
            type="button"
            className={`btn ${selected ? 'ghost' : 'primary'}`}
            onClick={onLearn}
            data-testid="gate-learn"
          >
            Create Demo Runtime
            <Icon name="arrow" size={16} />
          </button>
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
      <div className="gate-shell-foot">
        <button type="button" className="btn quiet" onClick={() => onMode('remote')}>
          Connect a remote runtime
        </button>
        <ShellSwitcher current="react" compact />
      </div>
    </div>
  );
}
