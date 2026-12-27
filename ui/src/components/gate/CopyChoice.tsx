import { compareWithCopy } from '@xln/core/node/storage/recovery/bundle/compare';
import { madeOn } from '../../runtime/recovery';
import type { RuntimeRecoveryCandidate } from '../../runtime/restore';
import { ErrorText } from '../ErrorText';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

export type CopyAnswer = RuntimeRecoveryCandidate | 'empty' | 'again';
export type CopyQuestion = {
  /** Newest first. */
  copies: readonly RuntimeRecoveryCandidate[];
  /** Derived primary Entity ID preview shown before restoring or starting fresh. */
  entityId?: string | undefined;
  /** Derived index-0 signer address. */
  signerId?: string | undefined;
  /** Why the tower could not say what it keeps. */
  doubt: string | null;
  /** The only copy is from before the reset. It brings back no balance, but the keys open a wallet. */
  beforeReset?: boolean;
  answer: (choice: CopyAnswer) => void;
};

const shortId = (value: string): string => (value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value);

/**
 * Keep only non-covered tower copies in the frontier so sorting stays transitive even with split branches,
 * while ALWAYS retaining any user-provided file (shown after the frontier if strictly covered).
 */
export function rankCopyChoices(copies: readonly RuntimeRecoveryCandidate[]): Readonly<{
  sorted: RuntimeRecoveryCandidate[];
  diverged: boolean;
}> {
  const isStrictlyCovered = (copy: RuntimeRecoveryCandidate, i: number) =>
    copies.some((other, j) =>
      i !== j
      && compareWithCopy(copy.tipBundle, other.tipBundle) === 'covered'
      && compareWithCopy(other.tipBundle, copy.tipBundle) === 'newer');
  const frontier = copies.filter((copy, i) => !isStrictlyCovered(copy, i));
  const coveredFiles = copies.filter((copy, i) => copy.source === 'file' && isStrictlyCovered(copy, i));
  const byRecency = (a: RuntimeRecoveryCandidate, b: RuntimeRecoveryCandidate) =>
    (b.runtimeHeight - a.runtimeHeight) || (b.createdAt - a.createdAt);
  const sortedFrontier = [...frontier].sort((a, b) => {
    const ab = compareWithCopy(a.tipBundle, b.tipBundle);
    const ba = compareWithCopy(b.tipBundle, a.tipBundle);
    if (ab === 'covered' && ba === 'newer') return 1;
    if (ab === 'newer' && ba === 'covered') return -1;
    return byRecency(a, b);
  });
  const sortedCoveredFiles = [...coveredFiles].sort(byRecency);
  const first = sortedFrontier[0];
  const diverged = first !== undefined && sortedFrontier.some((copy, i) => i > 0 && compareWithCopy(first.tipBundle, copy.tipBundle) === 'split');
  return { sorted: [...sortedFrontier, ...sortedCoveredFiles], diverged };
}

/** The same keys already have a wallet somewhere, or nobody can say. Its owner decides before anything opens here. */
export function CopyChoice({ copies, entityId, signerId, doubt, beforeReset, answer, onBack }: CopyQuestion & { onBack: () => void }) {
  const { sorted, diverged } = rankCopyChoices(copies);
  if (beforeReset) return (
    <div className="gate">
      <div className="gate-sheet">
        <div className="gate-form fade-in" data-testid="copy-before-reset">
          <h1>This backup is from before the reset</h1>
          {entityId ? (
            <div className="gate-identity-preview" data-testid="derived-entity-id">
              <span>Entity ID</span>
              <code className="mono" title={entityId}>{shortId(entityId)}</code>
            </div>
          ) : null}
          <p className="note">{walletErrorParts('RECOVERY_BUNDLE_BEFORE_RESET').sentence}</p>
          <button type="button" className="btn primary" onClick={() => answer('empty')}>Open with my keys</button>
          <button type="button" className="btn quiet" onClick={onBack}>Back</button>
        </div>
      </div>
    </div>
  );
  const file = sorted.find(copy => copy.source === 'file');
  return (
    <div className="gate">
      <div className="gate-sheet">
        <div className="gate-form fade-in" data-testid="copy-choice">
          <h1>{doubt ? 'The tower gave no clear answer' : diverged ? 'Choose which backup to restore' : file ? 'The tower keeps a newer copy' : 'Existing backup found'}</h1>
          {entityId ? (
            <div className="gate-identity-preview" data-testid="derived-entity-id">
              <span>Derived Entity ID</span>
              <code className="mono" title={entityId}>{shortId(entityId)}</code>
              {signerId ? <small className="mono" title={signerId}>Signer {shortId(signerId)}</small> : null}
            </div>
          ) : null}
          <p className="note">
            {doubt
              ? `It may keep a ${file ? 'newer copy than your file' : 'copy of this wallet'}. `
              : file ? '' : 'We derived your keys and found an encrypted archive on the backup tower for this Entity ID. Restore the newest archive to keep your balances, or start a fresh Runtime. '}
            {file
              ? 'An older copy misses every payment made after it, and your hub refuses to go on from it.'
              : 'Starting a fresh Runtime leaves the copy at the tower untouched.'}
          </p>
          {doubt && <div className="note" role="alert"><ErrorText message={doubt} /></div>}
          {sorted.map((copy, index) => {
            const isNewest = index === 0 && !doubt && !diverged;
            const entityCount = copy.metadataBundle.signers.length;
            return (
              <div key={copy.id} className={isNewest ? 'copy-archive-card newest' : 'copy-archive-card'} data-testid={isNewest ? 'copy-archive-newest' : 'copy-archive-row'}>
                <div className="copy-archive-head">
                  <strong>{copy.source === 'file' ? 'Your file' : 'Watchtower archive'}</strong>
                  {isNewest ? <span className="copy-archive-badge">Newest backup</span> : null}
                </div>
                <div className="copy-archive-meta num">
                  <span>{madeOn(copy)}</span>
                  <span>R{copy.runtimeHeight.toLocaleString('en-US')}</span>
                  {entityCount > 0 ? <span>{entityCount} {entityCount === 1 ? 'entity' : 'entities'}</span> : null}
                </div>
              </div>
            );
          })}
          {doubt && <button type="button" className="btn primary" onClick={() => answer('again')}>Try again</button>}
          {sorted.map((copy, index) => (
            <button
              key={copy.id}
              type="button"
              className={doubt || index > 0 ? 'btn' : 'btn primary'}
              data-testid={index === 0 ? 'copy-restore-newest' : undefined}
              onClick={() => answer(copy)}
            >
              {copy.source === 'file'
                ? 'Restore my file'
                : index === 0 && !diverged
                  ? 'Restore newest backup'
                  : `Restore archive R${copy.runtimeHeight}`}
            </button>
          ))}
          {!file && <button type="button" className="btn" data-testid="copy-start-fresh" onClick={() => answer('empty')}>Start a fresh Runtime with these keys</button>}
          <button type="button" className="btn quiet" onClick={onBack}>Back</button>
        </div>
      </div>
    </div>
  );
}
