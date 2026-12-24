import { useState } from 'react';
import { ClearOldData } from './gate/ClearOldData';
import { ErrorText } from './ErrorText';
import { Icon } from './Icons';
import { useApp, type VaultMeta } from '../runtime/store';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import { clearWalletState } from '../../../frontend/src/lib/utils/control/resetBrowserData';

type Props = {
  onMode: (mode: 'create' | 'import' | 'remote') => void;
  onUnlock: (vault: VaultMeta) => void;
  onLearn: () => void;
  testNetwork: boolean;
  /** This site runs a network with real money. A test wallet does not open there. */
  realNetwork: boolean;
  /** Saved wallets belong to a network that this site no longer runs. Nothing new opens before their data is cleared. */
  networkChanged: boolean;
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

export function GateWelcome({ onMode, onUnlock, onLearn, testNetwork, realNetwork, networkChanged }: Props) {
  const vaults = useApp(s => s.vaults).filter(vault => vault.kind !== 'sandbox');
  const activeId = useApp(s => s.activeVaultId);
  const selected = vaults.find(vault => vault.id === activeId);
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
      {/* One primary action. Keep the password-free demo first on a fresh testnet until mainnet. */}
      {testNetwork && (
        <>
          <button type="button" className={selected ? 'gate-link' : 'gate-primary'} onClick={onLearn}
            data-testid="gate-learn" aria-label="Open test wallet" aria-describedby="demo-description">
            {selected ? <><Icon name="bolt" />New test wallet</> : <>Open test wallet<Icon name="arrow" size={19} /></>}
          </button>
          <small id="demo-description" hidden={Boolean(selected)}>Random device key · Test funds only</small>
        </>
      )}
      {networkChanged ? <ClearOldData wallets={vaults} /> : (
        <>
          <button type="button" className="gate-link" onClick={() => onMode('create')}>
            <Icon name="plus" />Create a wallet
          </button>
          <button type="button" className="gate-link" onClick={() => onMode('import')} data-testid="gate-restore">
            <Icon name="download" />Restore a wallet
          </button>
          <details className="gate-options gate-extra" data-testid="gate-advanced">
            <summary><Icon name="settings" />Advanced options<Icon name="chevronDown" /></summary>
            {selected?.kind === 'test' && <DiscardTestWallet key={selected.id} vault={selected} />}
            <div className="gate-shell-foot">
              <button type="button" className="btn quiet" onClick={() => onMode('remote')}>
                Connect a remote runtime
              </button>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
