import { defaultTowerUrl } from '../../runtime/recovery';

type Props = {
  enabled: boolean;
  address: string;
  error: string;
  onToggle: (enabled: boolean) => void;
  onAddress: (address: string) => void;
};

/** Automatic encrypted backups, chosen before the wallet exists. The tower's answer appears beside its address. */
export function BackupChoice({ enabled, address, error, onToggle, onAddress }: Props) {
  return (
    <details className="disclosure" open={error !== '' || undefined}>
      <summary>Backup · {enabled ? 'to a tower, encrypted' : 'this device only'}</summary>
      <label className="check-row">
        <input type="checkbox" checked={enabled} onChange={event => onToggle(event.target.checked)} data-testid="create-backup" />
        Back up this wallet automatically
      </label>
      {enabled && (
        <label className="field">
          <span className="field-label">Backup tower</span>
          <input
            className="input"
            value={address}
            onChange={event => onAddress(event.target.value)}
            placeholder="https://tower.example.com"
            aria-invalid={error !== ''}
            data-testid="create-tower-url"
          />
        </label>
      )}
      <TowerError error={error} />
      <p className="note">
        Your name, passphrase and level bring back the keys. The backup brings back your account balances; it is
        encrypted before it leaves this device.
      </p>
      {!defaultTowerUrl() && <p className="note">This network has no default tower. Add the address of one you trust.</p>}
    </details>
  );
}

export function TowerError({ error }: { error: string }) {
  return error ? <p className="note st-dispute" role="alert" data-testid="tower-error">{error}</p> : null;
}
