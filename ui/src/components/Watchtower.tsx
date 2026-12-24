import { useTourObservations } from '../tour/observations';
import { PushNotifications } from './PushNotifications';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DisputeProtection } from './DisputeProtection';
import { ErrorText } from './ErrorText';
import { Icon } from './Icons';
import { getEmbeddedEnv } from '../runtime/adapter';
import { peekXLN } from '../runtime/xln-loader';
import { useApp } from '../runtime/store';
import { timeAgo } from '../runtime/format';
import { announceRecoveryChange, backUpToTowers, RECOVERY_CHANGED } from '../runtime/backup-records';
import { useBackupState, useTowerFindings } from '../runtime/backup-state';
import { TowerNotices } from './NewerState';
import {
  defaultTowerUrl,
  normalizeTowerUrl,
  readRecovery,
  readTowerCoverage,
  recoveryLookupKey,
  saveRecovery,
  towerHealth,
  type RecoveryConfig,
  type RecoveryMode,
  type TowerCoverage,
} from '../runtime/recovery';

export function Watchtower({ accountCount }: { accountCount: number }) {
  const activeVaultId = useApp(s => s.activeVaultId);
  const sessionSeeds = useApp(s => s.sessionSeeds);
  const height = useApp(s => s.height);
  const toast = useApp(s => s.toast);
  const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;

  const backup = useBackupState();
  const findings = useTowerFindings();
  const [config, setConfig] = useState(() => readRecovery(activeVaultId));
  const [draftUrl, setDraftUrl] = useState('');
  const [coverage, setCoverage] = useState<TowerCoverage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setConfig(readRecovery(activeVaultId)), [activeVaultId]);

  const xln = peekXLN();
  const env = getEmbeddedEnv();
  const lookupKey = useMemo(
    () => (xln && env && seed ? recoveryLookupKey(xln, String(env.runtimeId), seed) : ''),
    [xln, env, seed],
  );

  const refresh = useCallback(
    async (towers: string[]): Promise<void> => {
      if (!lookupKey || towers.length === 0) {
        setCoverage([]);
        return;
      }
      const entityId = useApp.getState().activeEntityId;
      const runtimeId = String(getEmbeddedEnv()?.runtimeId ?? '');
      const rows = await Promise.all(towers.map(url => readTowerCoverage(url, lookupKey)));
      setCoverage(rows);
      const receipt = rows.filter(row => row.protecting && !row.error).sort((a, b) => b.height - a.height)[0];
      if (receipt && entityId && runtimeId && entityId === useApp.getState().activeEntityId && runtimeId === String(getEmbeddedEnv()?.runtimeId ?? '')) useTourObservations.setState({ backup: { runtimeId, entityId, height: receipt.height, storedBytes: receipt.storedBytes } });
    },
    [lookupKey],
  );

  useEffect(() => {
    void refresh(config.towers);
  }, [config.towers, refresh]);

  /** The wallet-level service also runs while this panel is closed or unmounted. */
  useEffect(() => {
    const updated = (): void => { void refresh(config.towers); };
    window.addEventListener(RECOVERY_CHANGED, updated);
    return () => window.removeEventListener(RECOVERY_CHANGED, updated);
  }, [config.towers, refresh]);

  const keepsOther = (url: string): boolean => findings.some(finding => finding.url === url);
  const protecting = coverage.filter(row => row.protecting && !keepsOther(row.url));
  const covered = config.mode === 'tower' && protecting.length > 0;

  const changeConfig = (vaultId: string, next: RecoveryConfig): RecoveryConfig => {
    const saved = saveRecovery(vaultId, next);
    setConfig(saved);
    announceRecoveryChange();
    return saved;
  };
  const upload = async (vaultId: string, towers: string[]): Promise<boolean> => {
    if (!xln || !env || !seed) return false;
    const results = await backUpToTowers(vaultId, xln, env, seed, towers);
    const refused = results.filter(row => row.error);
    if (refused.length > 0) setError(refused.map(row => `${row.url}: ${row.error}`).join(' · '));
    return refused.length === 0 && results.every(row => !row.finding);
  };

  const setMode = async (mode: RecoveryMode): Promise<void> => {
    if (!activeVaultId) return;
    setError(null);
    if (mode === 'tower' && config.towers.length === 0) {
      setError('Add a tower first, then this wallet can back up to it.');
      return;
    }
    changeConfig(activeVaultId, { ...config, mode });
  };

  const addTower = async (): Promise<void> => {
    if (!activeVaultId) return;
    setBusy(true);
    setError(null);
    try {
      const url = normalizeTowerUrl(draftUrl);
      if (config.towers.includes(url)) throw new Error('That tower is already on the list.');
      // Refuse to list an address that has not answered as a tower: a row that
      // says "protecting you" must never be a typo the person cannot see.
      const health = await towerHealth(url);
      const next = changeConfig(activeVaultId, { mode: 'tower', towers: [...config.towers, url] });
      setDraftUrl('');
      toast(`Tower ${health.towerId} added`);
      await upload(activeVaultId, next.towers);
      await refresh(next.towers);
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : String(addError));
    } finally {
      setBusy(false);
    }
  };

  const removeTower = async (url: string): Promise<void> => {
    if (!activeVaultId) return;
    const towers = config.towers.filter(entry => entry !== url);
    changeConfig(activeVaultId, { mode: towers.length === 0 ? 'local' : config.mode, towers });
    setError(null);
    await refresh(towers);
  };

  const backupNow = async (): Promise<void> => {
    if (!activeVaultId) return;
    setBusy(true);
    setError(null);
    try {
      if (await upload(activeVaultId, config.towers)) toast(`Backed up frame #${height.toLocaleString('en-US')}`);
      await refresh(config.towers);
    } catch (backupError) {
      setError(backupError instanceof Error ? backupError.message : String(backupError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" data-testid="sovereignty-watchtower" data-covered={covered ? 'yes' : 'no'}>
      <h3 className="caps">Watchtower</h3>
      <p
        className={`note ${backup?.state === 'current' && !coverage.some(row => row.error) ? 'st-settled' : 'st-pending'}`}
        data-testid="watchtower-state"
      >
        {backup?.label ?? 'This wallet lives in a remote runtime. This device has no copy to back up.'}
      </p>
      <TowerNotices />
      <p className="note" style={{ marginTop: 8 }}>
        Your watchtower stores an encrypted backup. The key stays on this device.
        Keep your node online during cross-network swaps. The tower cannot settle them for you.
      </p>

      <div className="chips" style={{ marginTop: 12 }} role="radiogroup" aria-label="Recovery mode">
        <button
          type="button"
          className={config.mode === 'tower' ? 'active' : ''}
          onClick={() => void setMode('tower')}
          data-testid="watchtower-mode-tower"
        >
          Back up to a tower
        </button>
        <button
          type="button"
          className={config.mode === 'local' ? 'active' : ''}
          onClick={() => void setMode('local')}
          data-testid="watchtower-mode-local"
        >
          This device only
        </button>
      </div>

      {config.towers.map((url, index) => {
        const row = coverage.find(entry => entry.url === url);
        return (
          <div key={url} className={`row${index === 0 ? ' first' : ''}`} data-testid="watchtower-row" data-tower={url}>
            <span className="rt">
              <span className="tx">
                <span className="t mono">{url}</span>
                <span className="s">
                  {row?.error
                    ? <ErrorText message={row.error} />
                    : keepsOther(url)
                      ? 'keeps another copy, not the one of this device'
                    : row?.protecting
                      ? `holding your frame #${row.height.toLocaleString('en-US')} · ${Math.max(1, Math.round(row.storedBytes / 1024)).toLocaleString('en-US')} KB${row.storedAt > 0 ? ` · ${timeAgo(row.storedAt)}` : ''}`
                      : 'nothing stored yet'}
                </span>
              </span>
              <span className="r">
                <button
                  type="button"
                  className="btn quiet sm"
                  onClick={() => void removeTower(url)}
                  data-testid="watchtower-remove"
                  aria-label={`Remove ${url}`}
                >
                  <Icon name="trash" size={14} />
                  Remove
                </button>
              </span>
            </span>
          </div>
        );
      })}

      <div className="field" style={{ marginTop: 12 }}>
        <div className="field-head">
          <span className="field-label">Add a tower</span>
          {config.towers.length === 0 && defaultTowerUrl() ? (
            <button type="button" className="more" onClick={() => setDraftUrl(defaultTowerUrl())}>
              Use default tower
            </button>
          ) : null}
        </div>
        <div className="field-row">
          <input
            className="input mono"
            value={draftUrl}
            onChange={event => setDraftUrl(event.target.value)}
            placeholder={defaultTowerUrl() || 'https://tower.example.com'}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={error !== null}
            data-testid="watchtower-url"
          />
          <button
            type="button"
            className="btn"
            onClick={() => void addTower()}
            disabled={busy || !draftUrl.trim() || !activeVaultId}
            data-testid="watchtower-add"
          >
            <Icon name="plus" size={15} />
            Add
          </button>
        </div>
      </div>

      {error ? (
        <div className="note st-dispute" role="alert" data-testid="watchtower-error">
          <ErrorText message={error} />
        </div>
      ) : null}

      <h3 className="caps" style={{ marginTop: 16 }}>
        What is covered
      </h3>
      <div className="kv" data-testid="watchtower-coverage-backup">
        <span className="k">Copy your towers hold now</span>
        <span className={`v ${covered ? 'st-settled' : 'st-pending'}`}>
          {covered ? `frame #${Math.max(...protecting.map(row => row.height)).toLocaleString('en-US')}` : 'none'}
        </span>
      </div>
      <div className="kv" data-testid="watchtower-coverage-accounts">
        <span className="k">Accounts in the selected entity</span>
        <span className="v num">{accountCount.toLocaleString('en-US')}</span>
      </div>
      <DisputeProtection towers={config.mode === 'tower' ? config.towers : []} seed={seed} />
      <PushNotifications towers={config.towers} seed={seed} />
      <button
        type="button"
        className="btn quiet"
        style={{ marginTop: 12 }}
        onClick={() => void backupNow()}
        disabled={busy || config.towers.length === 0 || !seed}
        data-testid="watchtower-backup-now"
      >
        <Icon name="shield" size={15} />
        {busy ? 'Working…' : config.towers.length === 0 ? 'Back up now · add a tower first' : 'Back up now'}
      </button>
    </div>
  );
}
