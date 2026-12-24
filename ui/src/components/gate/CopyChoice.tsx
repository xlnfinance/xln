import { madeOn } from '../../runtime/recovery';
import type { RuntimeRecoveryCandidate } from '../../runtime/restore';
import { ErrorText } from '../ErrorText';
import { walletErrorParts } from '@xln/frontend/lib/utils/ui/walletError';

export type CopyAnswer = RuntimeRecoveryCandidate | 'empty' | 'again';
export type CopyQuestion = {
  /** Newest first. */
  copies: readonly RuntimeRecoveryCandidate[];
  /** Why the tower could not say what it keeps. */
  doubt: string | null;
  /** The only copy is from before the reset. It brings back no balance, but the keys open a wallet. */
  beforeReset?: boolean;
  answer: (choice: CopyAnswer) => void;
};

/** The same keys already have a wallet somewhere, or nobody can say. Its owner decides before anything opens here. */
export function CopyChoice({ copies, doubt, beforeReset, answer, onBack }: CopyQuestion & { onBack: () => void }) {
  if (beforeReset) return (
    <div className="gate">
      <div className="gate-sheet">
        <div className="gate-form fade-in" data-testid="copy-before-reset">
          <h1>This backup is from before the reset</h1>
          <p className="note">{walletErrorParts('RECOVERY_BUNDLE_BEFORE_RESET').sentence}</p>
          <button type="button" className="btn primary" onClick={() => answer('empty')}>Open with my keys</button>
          <button type="button" className="btn quiet" onClick={onBack}>Back</button>
        </div>
      </div>
    </div>
  );
  const file = copies.find(copy => copy.source === 'file');
  return (
    <div className="gate">
      <div className="gate-sheet">
        <div className="gate-form fade-in" data-testid="copy-choice">
          <h1>{doubt ? 'The tower gave no clear answer' : file ? 'The tower keeps a newer copy' : 'This wallet already exists'}</h1>
          <p className="note">
            {doubt
              ? `It may keep a ${file ? 'newer copy than your file' : 'copy of this wallet'}. `
              : file ? '' : 'The backup tower keeps a copy made with the same keys. Restore it to get your balance back. '}
            {file
              ? 'An older copy misses every payment made after it, and your hub refuses to go on from it.'
              : 'An empty wallet does not show that balance. Opening one leaves the copy at the tower as it is.'}
          </p>
          {doubt && <div className="note" role="alert"><ErrorText message={doubt} /></div>}
          {copies.map(copy => (
            <div key={copy.id} className="kv">
              <span className="k">{copy.source === 'file' ? 'Your file' : 'Tower'}</span>
              <span className="v num">{madeOn(copy)}</span>
            </div>
          ))}
          {doubt && <button type="button" className="btn primary" onClick={() => answer('again')}>Try again</button>}
          {copies.map((copy, index) => (
            <button key={copy.id} type="button" className={doubt || index > 0 ? 'btn' : 'btn primary'} onClick={() => answer(copy)}>
              {copy.source === 'file' ? 'Restore my file' : 'Restore from the tower'}
            </button>
          ))}
          {!file && <button type="button" className="btn" onClick={() => answer('empty')}>Open an empty wallet</button>}
          <button type="button" className="btn quiet" onClick={onBack}>Back</button>
        </div>
      </div>
    </div>
  );
}
