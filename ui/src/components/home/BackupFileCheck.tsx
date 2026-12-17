import type { useBackupFile } from '../../runtime/backup-file';
import { ErrorText } from '../ErrorText';

export function BackupFileCheck({ backup }: { backup: ReturnType<typeof useBackupFile> }) {
  if (!backup.fileName && !backup.error) return null;
  return (
    <div className="note" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      {backup.fileName && (
        <label className="field">
          Find {backup.fileName} in Downloads or the folder you chose. Select it below to verify your backup on this device.
          <input
            type="file"
            autoFocus
            accept=".json,application/json"
            data-testid="backup-check-file"
            disabled={backup.saving}
            style={{ maxWidth: '100%' }}
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void backup.verify(file);
            }}
          />
        </label>
      )}
      {backup.error && (
        <div role="alert">
          <ErrorText message={backup.error} />
        </div>
      )}
    </div>
  );
}
