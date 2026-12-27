import { useState, type ReactNode } from 'react';
import { ClearOldData } from './gate/ClearOldData';
import { ErrorText } from './ErrorText';
import { Icon } from './Icons';
import { useApp, type VaultMeta } from '../runtime/store';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { clearWalletState } from '../../../frontend/src/lib/utils/control/resetBrowserData';

type Props = {
  /** Opens what stands behind More. */
  onMode: (mode: 'import' | 'remote') => void;
  onUnlock: (vault: VaultMeta) => void;
  onLearn: () => void;
  testNetwork: boolean;
  /** This site runs a network with real money. A test wallet does not open there. */
  realNetwork: boolean;
  /** Saved wallets belong to a network that this site no longer runs. Nothing new opens before their data is cleared. */
  networkChanged: boolean;
  /** The form that opens or makes a wallet. */
  children: ReactNode;
};

const identity = (vault: VaultMeta) => `${vault.name} · ${vault.id.slice(-8)}`;

/** The list of the retired wallet app holds a wallet. Nothing opens it any more. */
const RETIRED_WALLETS = /"runtimes":\{"/;

/** Its random key may exist nowhere else, so one press only asks. */
function DiscardTestWallet({ vault }: { vault: VaultMeta }) {
  const removeVault = useApp(s => s.removeVault);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState('');
  const discard = async (): Promise<void> => {
    try {
      await clearWalletState(vault.id);
      await removeVault(vault.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  if (!asking)
    return (
      <button type="button" className="gate-link" onClick={() => setAsking(true)} data-testid="gate-discard-test">
        Discard {vault.name}
      </button>
    );
  return (
    <div className="note" role="group" aria-label={`Discard ${vault.name}`}>
      <p>This deletes the key of {vault.name}. Without its recovery phrase nobody can open it again.</p>
      {error && <div role="alert"><ErrorText message={error} /></div>}
      <button type="button" className="btn danger sm" onClick={() => void discard()} data-testid="gate-discard-confirm">Discard it</button>
      <button type="button" className="btn quiet sm" onClick={() => setAsking(false)}>Keep it</button>
    </div>
  );
}

/**
 * Owner decision 2026-12-27: the first page is the form itself, a name and a passphrase, and not a list of ways in.
 * Everything else stands behind More. A wallet that this browser used last comes first, with one button.
 */
export function GateWelcome({ onMode, onUnlock, onLearn, testNetwork, realNetwork, networkChanged, children }: Props) {
  const vaults = useApp(s => s.vaults).filter(vault => vault.kind !== 'sandbox');
  const activeId = useApp(s => s.activeVaultId);
  const last = vaults.find(vault => vault.id === activeId);
  const [another, setAnother] = useState(false);
  const selected = another && !networkChanged ? undefined : last;
  const others = vaults.filter(vault => vault.id !== selected?.id);
  const origin = (vault: VaultMeta) => realNetwork && vault.kind === 'test' ? ' · belongs to the test network' : '';
  return (
    <div className="gate-cards gate-welcome fade-in">
      {testNetwork && RETIRED_WALLETS.test(localStorage.getItem('xln-vaults') ?? '') && (
        <p className="note" data-testid="gate-retired-wallet">
          This testnet started again. The old demo wallet in this browser cannot be opened here.
        </p>
      )}
      {selected && isInactiveTabStandby() ? (
        <p className="note" role="status" data-testid="gate-taken-over">
          Opened in another tab. Select your wallet to use it here.
        </p>
      ) : null}
      {selected && (
        <button type="button" className="gate-primary" aria-label="Continue" aria-describedby="gate-identity" onClick={() => onUnlock(selected)}>
          <span id="gate-identity">
            {selected.name} <small className="mono" title={selected.id}>{selected.id.slice(-8)}</small>
            {origin(selected) && <small>{origin(selected)}</small>}
          </span>
          <Icon name="arrow" size={19} />
        </button>
      )}
      {!selected && !networkChanged && children}
      {others.length > 0 && (
        <details className="gate-options">
          <summary><Icon name="wallet" />{selected ? 'Choose another wallet' : 'Saved wallets'} ({others.length})<Icon name="chevronDown" /></summary>
          {others.map(vault => (
            <button key={vault.id} type="button" className="gate-wallet-row" onClick={() => onUnlock(vault)}>
              <span>{identity(vault)}{origin(vault)}</span>
              <Icon name="arrow" />
            </button>
          ))}
        </details>
      )}
      {networkChanged ? <ClearOldData wallets={vaults} /> : (
        <details className="gate-options entry-more" data-testid="gate-advanced">
          <summary>More<Icon name="chevronDown" /></summary>
          {selected && (
            <button type="button" className="gate-link" onClick={() => setAnother(true)} data-testid="gate-another">
              <Icon name="plus" />Use another name
            </button>
          )}
          {testNetwork && (
            <>
              <button type="button" className="gate-link" onClick={onLearn}
                data-testid="gate-learn" aria-label="Open test wallet" aria-describedby="demo-description">
                <Icon name="bolt" />Open test wallet
              </button>
              <small id="demo-description">No password. Random device key · Test funds only</small>
            </>
          )}
          <button type="button" className="gate-link" onClick={() => onMode('import')} data-testid="gate-restore">
            <Icon name="download" />Restore a wallet
          </button>
          <button type="button" className="gate-link" onClick={() => onMode('remote')}>
            <Icon name="settings" />Connect a remote runtime
          </button>
          {selected?.kind === 'test' && <DiscardTestWallet key={selected.id} vault={selected} />}
        </details>
      )}
    </div>
  );
}
