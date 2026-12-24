import { useState } from 'react';
import { ErrorText } from './ErrorText';
import { useTowerFindings } from '../runtime/backup-state';
import { findCopy, loadNewerState, standingOf, type CopySource } from '../runtime/newer-state';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';
import { findingText, madeOn } from '../runtime/recovery';
import type { RuntimeRecoveryCandidate } from '../runtime/restore';
import { useApp } from '../runtime/store';

type Answer = Awaited<ReturnType<typeof loadNewerState>>;
const ANSWER: Record<Answer, string> = {
  newer: 'The newer state is loaded. If a payment was still pending here, check Activity before you send it again.',
  covered: 'Your state here is as new or newer. Nothing changed.',
  split: 'This device and the copy each have changes that the other one does not have. Nothing changed. Save a backup file of this device now.',
  kept: 'Nothing changed. This wallet goes on from its own state.',
};

const failureText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** One action at a time, with its failure beside it. */
function useWork() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(failureText(cause));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** The screen that asked goes away while the wallet is closed, so every answer is a toast. */
const goOnFrom = async (copy: RuntimeRecoveryCandidate): Promise<void> => {
  const { toast } = useApp.getState();
  try {
    const answer = await loadNewerState(copy);
    toast(ANSWER[answer], answer === 'split' ? 'danger' : 'info');
  } catch (cause) {
    toast(failureText(cause), 'danger');
  }
};

/** Towers that keep another copy than this device has. Until that is settled, they take no backup of it. */
export function TowerNotices() {
  const { busy, error, run } = useWork();
  const load = (tower: string) => run(async () => {
    const found = await findCopy({ tower });
    if (found.state !== 'copy') throw new Error(found.reason);
    await goOnFrom(found.copy);
  });
  const findings = useTowerFindings();
  return (
    <>
      {findings.map(finding => (
        <section key={finding.url} className="notice" role="alert" data-testid="tower-notice" data-state={finding.state}>
          <p>{findingText(finding)}</p>
          {finding.state === 'newer' && (
            <button type="button" className="btn primary sm" disabled={busy} onClick={() => void load(finding.url)}>
              {busy ? 'Working…' : 'Load the newer state'}
            </button>
          )}
          {error && <ErrorText message={error} />}
        </section>
      ))}
    </>
  );
}

type Found = { copy: RuntimeRecoveryCandidate } | { text: string };

/** A copy that this device was never told about: a saved file, or a tower that is not on its list. */
export function LoadNewerState() {
  const local = useApp(s => Boolean(s.activeVaultId && s.sessionSeeds[s.activeVaultId]));
  const { busy, error, run } = useWork();
  const [address, setAddress] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const look = (source: CopySource) => run(async () => {
    setFound(null);
    const held = await findCopy(source);
    if (held.state === 'newer-app') return setFound({ text: 'A newer version of this app wrote this copy. Update the app first. Nothing changed.' });
    if (held.state === 'before-reset') return setFound({ text: `${walletErrorParts(held.reason).sentence} Nothing changed.` });
    if (held.state === 'broken') return setFound({ text: 'This copy does not belong to this wallet, or it is damaged. Nothing changed.' });
    if (held.state === 'none') return setFound({ text: 'This tower keeps no copy of this wallet. Nothing changed.' });
    if (held.state !== 'copy') throw new Error(held.reason);
    const standing = await standingOf(held.copy);
    setFound(standing === 'newer' ? { copy: held.copy } : { text: ANSWER[standing] });
  });
  if (!local) return null;
  return (
      <div className="setting" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }} data-testid="load-newer-state">
        <div>
          <div className="t">Load a newer state</div>
          <div className="s">When this wallet was used on another device since. Your keys stay the same.</div>
        </div>
        <label className="field">
          <span className="field-label">From a backup file</span>
          <input className="input" type="file" accept=".json,application/json" disabled={busy} data-testid="newer-state-file"
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void look({ file });
            }} />
        </label>
        <label className="field">
          <span className="field-label">From a backup tower</span>
          <span className="field-row">
            <input className="input" value={address} onChange={event => setAddress(event.target.value)}
              placeholder="https://tower.example.com" spellCheck={false} data-testid="newer-state-tower" />
            <button type="button" className="btn" disabled={busy || !address.trim()} onClick={() => void look({ tower: address })}>
              {busy ? 'Working…' : 'Ask'}
            </button>
          </span>
        </label>
        {found && (
          <div className="note" role="status" data-testid="newer-state-answer">
            {'text' in found ? found.text : (
              <>
                <p>This copy of {madeOn(found.copy)} is newer than the state on this device.</p>
                <button type="button" className="btn primary sm" disabled={busy} onClick={() => void run(() => goOnFrom(found.copy))}>
                  {busy ? 'Working…' : 'Load the newer state'}
                </button>
              </>
            )}
          </div>
        )}
        {error && <div className="note issue" role="alert"><ErrorText message={error} /></div>}
      </div>
  );
}

/** Stands in front of the closed wallet, so that nothing else opens while its state is replaced. */
export function ReplacingState() {
  const replacing = useApp(s => s.replacing);
  const { busy, error, run } = useWork();
  if (!replacing) return null;
  const { step, file } = replacing;
  return (
    <div className="gate">
      <div className="gate-sheet">
        {file ? (
          <div className="gate-form fade-in" data-testid="newer-state-file-check">
            <h2>{step}</h2>
            <p className="note">
              The newer state replaces the one on this device, so keep a file of this one. It was just saved as {file.name}.
              Choose it here to show that you have it. The newer state is loaded after that.
            </p>
            <label className="field">
              <span className="field-label">The saved file</span>
              <input className="input" type="file" accept=".json,application/json" disabled={busy} data-testid="newer-state-saved"
                onChange={event => {
                  const chosen = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (chosen) void run(() => file.check(chosen));
                }} />
            </label>
            {error && <div className="note issue" role="alert"><ErrorText message={error} /></div>}
            <button type="button" className="btn" onClick={file.download}>Save the file again</button>
            <button type="button" className="btn quiet" onClick={file.keep}>Go on with the state on this device</button>
          </div>
        ) : (
          <div className="gate-busy fade-in" data-testid="gate-busy">
            <p className="caps">{step}</p>
            <div className="gate-progress gate-progress-indeterminate" role="progressbar" aria-label={step}><span /></div>
          </div>
        )}
      </div>
    </div>
  );
}
