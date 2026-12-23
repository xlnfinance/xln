import { hubDirectoryLabel } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { Icon } from './Icons';
import { ShellSwitcher } from './ShellSwitcher';
import { useApp, type VaultMeta } from '../runtime/store';
import { isInactiveTabStandby } from '../../../frontend/src/lib/utils/control/activeTabLock';
import type { StackHub } from '../runtime/hosted';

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
  const selected = vaults.find(vault => vault.id === activeId);
  const chosenHub = testHubs.find(hub => hub.entityId === testHubId);
  const others = vaults.filter(vault => vault.id !== selected?.id);
  return (
    <div className="gate-cards gate-welcome fade-in">
      {selected && isInactiveTabStandby() ? (
        <p className="note" role="status" data-testid="gate-taken-over">
          Opened in another tab. Select your wallet to use it here.
        </p>
      ) : null}
      {selected && (
        <button type="button" className="gate-primary" aria-label="Continue" aria-describedby="gate-identity" onClick={() => onUnlock(selected)}>
          <span id="gate-identity">
            {selected.name} <small className="mono" title={selected.id}>{selected.id.slice(-8)}</small>
          </span>
          <Icon name="arrow" size={19} />
        </button>
      )}
      {others.length > 0 && (
        <details className="gate-options">
          <summary><Icon name="wallet" />{selected ? 'Choose another wallet' : 'Saved wallets'} ({others.length})<Icon name="chevronDown" /></summary>
          {others.map(vault => (
            <button key={vault.id} type="button" className="gate-wallet-row" onClick={() => onUnlock(vault)}>
              <span>{identity(vault)}</span>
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
          <small id="demo-description" hidden={Boolean(selected)}>Password-free demo · Test funds only</small>
        </>
      )}
      <button type="button" className="gate-link" onClick={() => onMode('create')}>
        <Icon name="plus" />{testNetwork ? 'Create a wallet with a passphrase' : 'Create a wallet'}
      </button>
      <button type="button" className="gate-link" onClick={() => onMode('import')}>
        <Icon name="download" />Restore a wallet
      </button>
      <details className="gate-options gate-extra" data-testid="gate-advanced">
        <summary><Icon name="settings" />Advanced options<Icon name="chevronDown" /></summary>
        {selected?.kind === 'test' && (
          <button type="button" className="gate-link" onClick={() => void removeVault(selected.id)} data-testid="gate-discard-test">
            Discard {selected.name}
          </button>
        )}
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
