import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../Icons';
import { getEmbeddedEnv } from '../../runtime/adapter';
import { peekXLN } from '../../runtime/xln-loader';
import { useApp } from '../../runtime/store';
import { readRecovery, readTowerCoverage, recoveryLookupKey, type TowerCoverage } from '../../runtime/recovery';
import { timeAgo } from '../../runtime/format';

/**
 * Security & Watchtower enforcement card: surfaces live Watchtower receipt
 * height, dispute posture, and explicit tower errors directly on Home.
 */
export function RecoveryCoverageCard({
  accountCount,
  disputedCount = 0,
}: {
  accountCount: number;
  disputedCount?: number;
}) {
  const navigate = useNavigate();
  const activeVaultId = useApp(s => s.activeVaultId);
  const sessionSeeds = useApp(s => s.sessionSeeds);
  const runtimeHeight = useApp(s => s.height);
  const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;
  const [coverage, setCoverage] = useState<TowerCoverage[]>([]);
  const [towers, setTowers] = useState<string[]>(() => readRecovery(activeVaultId).towers);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    setTowers(readRecovery(activeVaultId).towers);
  }, [activeVaultId]);

  const xln = peekXLN();
  const env = getEmbeddedEnv();
  const lookupKey = useMemo(
    () => (xln && env && seed ? recoveryLookupKey(xln, String(env.runtimeId), seed) : ''),
    [xln, env, seed],
  );

  useEffect(() => {
    let cancelled = false;
    if (!lookupKey || towers.length === 0) {
      setCoverage([]);
      return;
    }
    void Promise.all(towers.map(url => readTowerCoverage(url, lookupKey))).then(rows => {
      if (!cancelled) setCoverage(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [lookupKey, towers, refreshTick]);

  useEffect(() => {
    const onUpdated = (): void => {
      setTowers(readRecovery(activeVaultId).towers);
      setRefreshTick(tick => tick + 1);
    };
    window.addEventListener('xln-recovery-updated', onUpdated);
    return () => window.removeEventListener('xln-recovery-updated', onUpdated);
  }, [activeVaultId]);

  const protecting = coverage.filter(row => row.protecting && !row.error);
  const failed = coverage.filter(row => Boolean(row.error));
  const latest = protecting.sort((a, b) => b.height - a.height)[0];
  const latestHeight = latest?.height ?? 0;
  const staleReceipt = Boolean(latest && runtimeHeight > 0 && latestHeight < runtimeHeight);
  const stateTone =
    failed.length > 0 || disputedCount > 0 ? 'danger' : protecting.length > 0 && !staleReceipt ? 'protected' : 'warn';

  return (
    <section
      className={`side-card recovery-coverage-card tone-${stateTone}`}
      aria-label="Watchtower and recovery coverage"
      data-testid="home-recovery-coverage"
    >
      <div className="recovery-coverage-head">
        <span className={`recovery-pill ${stateTone}`}>
          <span className="status-pulse" aria-hidden />
          <Icon name="shield" size={13} />
          {failed.length > 0
            ? 'Tower error'
            : disputedCount > 0
              ? `${disputedCount} active dispute`
              : protecting.length > 0
                ? staleReceipt
                  ? `Backup behind · #${latestHeight}`
                  : `Watchtower · ${protecting.length} live`
                : 'Local backup only'}
        </span>
        <button
          type="button"
          className="more"
          onClick={() => navigate('/sovereignty')}
          data-testid="home-recovery-manage"
        >
          Security →
        </button>
      </div>
      <div className="side-box recovery-coverage-body">
        <div className="security-grid">
          <div>
            <span className="sec-k">Tower receipt</span>
            <strong className="sec-v num">
              {latest ? `#${latest.height.toLocaleString('en-US')}` : '—'}
            </strong>
          </div>
          <div>
            <span className="sec-k">{protecting.length > 0 && !staleReceipt ? 'Accounts covered' : 'Tower coverage'}</span>
            <strong className="sec-v num">
              {protecting.length > 0
                ? staleReceipt
                  ? `Up to #${latestHeight} / #${runtimeHeight}`
                  : `${accountCount} ${accountCount === 1 ? 'account' : 'accounts'}`
                : accountCount > 0
                  ? `0 / ${accountCount} backed up`
                  : 'None (local only)'}
            </strong>
          </div>
        </div>
        {latest?.storedAt ? (
          <p className="note security-foot">
            {staleReceipt
              ? `Last backup #${latest.height} (${timeAgo(latest.storedAt)}) trails runtime #${runtimeHeight}; newer accounts/state are unbacked`
              : `Backup synced ${timeAgo(latest.storedAt)} · configure dispute defense in Security`}
          </p>
        ) : (
          <p className="note security-foot">
            {towers.length === 0
              ? 'No watchtower set. Add one in Security for offline dispute defense.'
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
