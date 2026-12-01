import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../Icons';
import { getEmbeddedEnv } from '../../runtime/adapter';
import { peekXLN } from '../../runtime/xln-loader';
import { useApp } from '../../runtime/store';
import { readRecovery, readTowerCoverage, recoveryLookupKey, type TowerCoverage } from '../../runtime/recovery';
import { timeAgo } from '../../runtime/format';

/**
 * Account-level recovery coverage card: surfaces live Watchtower receipt height
 * and explicit tower errors directly on Home so protection is never silent.
 */
export function RecoveryCoverageCard({ accountCount }: { accountCount: number }) {
  const navigate = useNavigate();
  const activeVaultId = useApp(s => s.activeVaultId);
  const sessionSeeds = useApp(s => s.sessionSeeds);
  const height = useApp(s => s.height);
  const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;
  const [coverage, setCoverage] = useState<TowerCoverage[]>([]);
  const [towers, setTowers] = useState<string[]>(() => readRecovery(activeVaultId).towers);

  useEffect(() => {
    setTowers(readRecovery(activeVaultId).towers);
  }, [activeVaultId]);

  const xln = peekXLN();
  const env = getEmbeddedEnv();
  const lookupKey = useMemo(
    () => (xln && env && seed ? recoveryLookupKey(xln, String(env.runtimeId), seed) : ''),
    [xln, env, seed],
  );

  const refresh = useCallback(async (urls: string[]) => {
    if (!lookupKey || urls.length === 0) {
      setCoverage([]);
      return;
    }
    const rows = await Promise.all(urls.map(url => readTowerCoverage(url, lookupKey)));
    setCoverage(rows);
  }, [lookupKey]);

  useEffect(() => {
    void refresh(towers);
  }, [towers, height, refresh]);

  useEffect(() => {
    const onUpdated = (): void => {
      const next = readRecovery(activeVaultId).towers;
      setTowers(next);
      void refresh(next);
    };
    window.addEventListener('xln-recovery-updated', onUpdated);
    return () => window.removeEventListener('xln-recovery-updated', onUpdated);
  }, [activeVaultId, refresh]);

  const protecting = coverage.filter(row => row.protecting && !row.error);
  const failed = coverage.filter(row => Boolean(row.error));
  const latest = protecting.sort((a, b) => b.height - a.height)[0];
  const stateTone = protecting.length > 0 ? 'protected' : failed.length > 0 ? 'danger' : 'warn';

  return (
    <section
      className={`side-card recovery-coverage-card tone-${stateTone}`}
      aria-label="Watchtower and recovery coverage"
      data-testid="home-recovery-coverage"
    >
      <div className="recovery-coverage-head">
        <span className={`recovery-pill ${stateTone}`}>
          <Icon name="shield" size={13} />
          {protecting.length > 0
            ? `Protected · ${protecting.length} ${protecting.length === 1 ? 'tower' : 'towers'}`
            : failed.length > 0
              ? 'Tower error'
              : 'Local backup only'}
        </span>
        <button
          type="button"
          className="more"
          onClick={() => navigate('/sovereignty')}
          data-testid="home-recovery-manage"
        >
          Manage
        </button>
      </div>
      <div className="side-box recovery-coverage-body">
        {latest ? (
          <p className="note">
            Latest signed receipt at frame <strong className="num">#{latest.height.toLocaleString('en-US')}</strong>
            {latest.storedAt ? ` · ${timeAgo(latest.storedAt)}` : ''} · covering {accountCount}{' '}
            {accountCount === 1 ? 'account' : 'accounts'}.
          </p>
        ) : (
          <p className="note">
            {towers.length === 0
              ? 'Add a watchtower so signed proofs stay backed up and countered while this device is offline.'
              : 'Waiting for first confirmed tower receipt.'}
          </p>
        )}
        {failed.length > 0 ? (
          <ul className="recovery-errors" role="alert">
            {failed.map(row => (
              <li key={row.url}>
                <code>{row.url}</code>: {row.error}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
