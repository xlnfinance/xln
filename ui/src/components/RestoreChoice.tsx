import { TowerError } from './gate/BackupChoice';
import { Picker } from './Picker';

type Props = {
  enabled: boolean;
  /** What the person brings: it decides what comes back without a backup. */
  secret: 'words' | 'name, passphrase and level';
  address: string;
  towerError: string;
  source: 'tower' | 'file';
  /** The browser forgets a chosen file when the form is left; the wallet still holds it. */
  fileName: string | undefined;
  onToggle: (enabled: boolean) => void;
  onAddress: (address: string) => void;
  onSource: (source: 'tower' | 'file') => void;
  onFile: (file: File | null) => void;
};

export function RestoreChoice({ enabled, secret, address, towerError, source, fileName, onToggle, onAddress, onSource, onFile }: Props) {
  return (
    <div className="field">
      <label className="check-row">
        <input type="checkbox" checked={enabled} onChange={event => onToggle(event.target.checked)} data-testid="restore-from-tower" />
        <span>{secret === 'words' ? 'I have a backup file or tower' : 'Restore an existing wallet'}</span>
      </label>
      {!enabled && (
        <p className={`note${secret === 'words' ? ' issue' : ''}`} data-testid="restore-keys-only">
          {secret === 'words' ? 'These words restore your keys. ' : ''}
          Restoring balances also requires a backup file or tower.
        </p>
      )}
      {enabled && (
        <>
          <div className="field">
            <span className="field-label">Backup source</span>
            <Picker label="Backup source" testId="restore-source" value={source} onChange={onSource}
              choices={[
                { id: 'tower' as const, name: 'Backup tower', mark: null },
                { id: 'file' as const, name: 'Saved backup file', mark: null },
              ]} />
          </div>
          {source === 'file' ? (
            <label className="field">
              <span className="field-label">Encrypted backup file</span>
              <input className="input" type="file" accept=".json,application/json" required={!fileName} onChange={event => onFile(event.target.files?.[0] ?? null)} data-testid="restore-file" />
              {fileName && <span className="note">Using {fileName}</span>}
            </label>
          ) : (
            <>
              <label className="field">
                <span className="field-label">Your backup tower</span>
                <input className="input" value={address} onChange={event => onAddress(event.target.value)} placeholder="https://your-tower.example" required data-testid="restore-tower-url" />
              </label>
              <TowerError error={towerError} />
            </>
          )}
          <p className="note">
            The backup is opened and checked here with your {secret}. It restores only into a browser that has no data for
            this wallet yet.
          </p>
        </>
      )}
    </div>
  );
}
