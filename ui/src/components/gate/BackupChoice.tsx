import { defaultTowerUrl } from '../../runtime/recovery';

type Props = {
  enabled: boolean;
  address: string;
  error: string;
  onToggle: (enabled: boolean) => void;
  onAddress: (address: string) => void;
};

/** Automatic encrypted backups, chosen before the wallet opens. The tower's answer appears beside its address. */
export function BackupChoice({ enabled, address, error, onToggle, onAddress }: Props) {
  return (
    <section>
      <label className="setup-switch">
        <span>
          <strong>Back up my balance</strong>
          <small>
            {enabled
              ? 'An encrypted copy goes to a backup tower, a server that keeps it for you. Only your recovery phrase or passphrase opens it. You find the phrase in Settings.'
              : 'Your balance is kept on this device only, until you save a backup yourself.'}
          </small>
        </span>
        <input type="checkbox" role="switch" className={enabled ? 'switch on' : 'switch'} checked={enabled}
          onChange={event => onToggle(event.target.checked)} data-testid="create-backup" />
      </label>
      {enabled && (
        <>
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
          <TowerError error={error} />
          {!defaultTowerUrl() && <p className="note">This network has no default tower. Add the address of one you trust.</p>}
        </>
      )}
    </section>
  );
}

/** The setup form is longer than a phone screen, so the answer is brought to the person. */
const reveal = (node: HTMLElement | null): void => node?.scrollIntoView({ block: 'center' });

export function TowerError({ error }: { error: string }) {
  return error ? <p ref={reveal} className="note st-dispute" role="alert" data-testid="tower-error">{error}</p> : null;
}
