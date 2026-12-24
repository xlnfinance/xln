import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sheet } from '../Sheet';
import { Icon } from '../Icons';
import { useApp, type VaultKind, type VaultMeta } from '../../runtime/store';
import { lockEmbeddedRuntime } from '../../runtime/adapter';
import { workLabel } from '../../runtime/brainvault';
import { forgetBackups } from '../../runtime/backup-records';
import { forgetProtection } from '../../runtime/protection-session';
import { setManualGateFlag } from '../../runtime/hosted';
import { hasPasswordVault } from '../../../../frontend/src/lib/security/passwordVault';
import { clearWalletState } from '../../../../frontend/src/lib/utils/control/resetBrowserData';
import { hashToAvatar } from '@xln/core/presentation/identity-display';
import { PasswordEntry } from '../PasswordEntry';
import { NodeVault } from './NodeVault';
import { RevealPhrase } from './RevealPhrase';

const KIND_LABEL: Record<VaultKind, string> = {
  brainvault: 'Opens with name, passphrase and level',
  mnemonic: 'Opens with a recovery phrase',
  test: 'Demo',
  sandbox: 'Offline sandbox',
  remote: 'Remote runtime',
};

export function Vault() {
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId) ?? null);
  const seed = useApp(s => (s.activeVaultId ? s.sessionSeeds[s.activeVaultId] : undefined));
  const toast = useApp(s => s.toast);
  const [revealing, setRevealing] = useState(false);
  const [enrolling, setEnrolling] = useState(false);

  if (enrolling && vault && seed)
    return (
      <PasswordEntry
        id={vault.id}
        name={vault.name}
        seed={seed}
        onBack={() => setEnrolling(false)}
        onOpen={async () => {
          await useApp.getState().finishPasswordEnrollment(vault.id);
          setEnrolling(false);
          toast('Local password saved.');
        }}
      />
    );

  return (
    <>
      <div className="sect">
        <h3 className="caps">Wallet</h3>
      </div>
      {vault && <VaultIdentity vault={vault} />}
      <div style={{ display: 'flex', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
        <NodeVault />
        {seed && vault && vault.kind !== 'sandbox' && !hasPasswordVault(vault.id) && (
          <button type="button" className="btn ghost sm" onClick={() => setEnrolling(true)}>
            <Icon name="lock" size={14} /> Set a local password
          </button>
        )}
        {seed && (
          <button type="button" className="btn ghost sm" onClick={() => setRevealing(true)}>
            <Icon name="eye" size={14} /> Reveal recovery phrase
          </button>
        )}
      </div>
      {revealing && vault && seed && <RevealPhrase vault={vault} seed={seed} onClose={() => setRevealing(false)} />}
    </>
  );
}

function VaultIdentity({ vault }: { vault: VaultMeta }) {
  return (
    <>
      <div className="setting first">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <img src={hashToAvatar(vault.id, 36)} alt="" width={36} height={36} style={{ borderRadius: 8, flexShrink: 0 }} />
          <div>
            <div className="t">{vault.name}</div>
            <div className="s">
              {KIND_LABEL[vault.kind]} · {vault.id.slice(0, 10)}…{vault.id.slice(-6)}
            </div>
          </div>
        </div>
      </div>
      {vault.kind === 'brainvault' && (
        <div className="setting" data-testid="vault-level">
          <div>
            <div className="t">Level</div>
            <div className="s">You need it, with your exact name and passphrase, to open this wallet on another device.</div>
          </div>
          <span className="num" style={{ whiteSpace: 'nowrap' }}>{vault.brainvault ? workLabel(vault.brainvault) : 'not recorded on this device'}</span>
        </div>
      )}
    </>
  );
}

/** Forgetting destroys the only local copy of the keys, so it never sits next to Lock. */
export function ForgetVault() {
  const vault = useApp(s => s.vaults.find(entry => entry.id === s.activeVaultId));
  const removeVault = useApp(s => s.removeVault);
  const toast = useApp(s => s.toast);
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  if (!vault || vault.kind === 'sandbox') return null;
  const forget = async (): Promise<void> => {
    setManualGateFlag();
    try {
      await lockEmbeddedRuntime(async () => () => clearWalletState(vault.id));
      await removeVault(vault.id);
      forgetBackups(vault.id);
      forgetProtection(vault.id);
      navigate('/', { replace: true });
      toast('Wallet forgotten on this device.');
    } catch (error) {
      toast(`Could not forget wallet: ${error instanceof Error ? error.message : String(error)}`, 'danger');
    }
  };
  return (
    <div className="setting first" style={{ marginTop: 40 }}>
      <div>
        <div className="t">Forget this wallet</div>
        <div className="s">Removes its key and its data from this device. Only your recovery details and a backup bring it back.</div>
      </div>
      <button type="button" className="btn danger sm" onClick={() => setAsking(true)} data-testid="vault-forget">
        <Icon name="trash" size={14} /> Forget
      </button>
      {asking && (
        <Sheet title="Forget this wallet?" onClose={() => setAsking(false)}>
          <p className="note">
            This removes its key and its data from this device. Save your recovery phrase and a backup first; you need both
            to get your balances back.
          </p>
          <button type="button" className="btn danger" onClick={() => void forget()}>
            I saved my recovery details · Forget wallet
          </button>
        </Sheet>
      )}
    </div>
  );
}
