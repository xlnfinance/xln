import { useMemo, useState } from 'react';
import { disablePush, enablePush, pushDeviceAvailable, readPushWakeRegistrationRecords } from '../runtime/push';
import { runtimeIdForSeed } from '../runtime/keys';
import { useApp } from '../runtime/store';

export function PushNotifications({ seed, towers }: { seed: string | null | undefined; towers: string[] }) {
  const entityId = useApp(state => state.activeEntityId);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const runtimeId = useMemo(() => (seed ? runtimeIdForSeed(seed) : ''), [seed]);
  const records = runtimeId && entityId ? readPushWakeRegistrationRecords(runtimeId, entityId) : [];
  const act = async (enable: boolean): Promise<void> => {
    if (!seed || !entityId) return;
    setBusy(true);
    setNotice('');
    setFailed(false);
    try {
      if (enable) await enablePush(seed, entityId, towers);
      else await disablePush(seed, records);
      setNotice(enable ? 'The tower will notify this device. No notification has been tried yet.' : 'Notifications are off.');
    } catch (error) {
      setFailed(true);
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <details style={{ marginTop: 18 }} data-testid="push-notifications">
      <summary className="caps">Dispute notifications</summary>
      <p className="note">
        Get a reminder to open your wallet when a dispute starts. It does not answer the dispute for you.
      </p>
      {!pushDeviceAvailable() && (
        <p className="note">
          This browser cannot get notifications from this site: the site has no key for Web Push.
        </p>
      )}
      <p className="note">Towers that notify this device: {records.length}</p>
      <button
        type="button"
        className="btn quiet"
        disabled={busy || !seed || !towers.length || !pushDeviceAvailable()}
        onClick={() => void act(true)}
      >
        Turn on notifications
      </button>
      {records.length > 0 && (
        <button type="button" className="btn quiet" disabled={busy || !seed} onClick={() => void act(false)}>
          Turn off notifications
        </button>
      )}
      {notice && (
        <p className="note" role={failed ? 'alert' : 'status'}>
          {notice}
        </p>
      )}
      {records.map(record => (
        <details key={`${record.towerUrl}:${record.tokenHash}`}>
          <summary>{record.towerUrl}</summary>
          <p className="note mono" style={{ overflowWrap: 'anywhere' }}>
            {record.tokenHash}
          </p>
        </details>
      ))}
    </details>
  );
}
