import { madeOn } from '../../runtime/recovery';
import type { RuntimeRecoveryCandidate } from '../../runtime/restore';
import { ErrorText } from '../ErrorText';

export type CopyAnswer = RuntimeRecoveryCandidate | 'empty' | 'again';
export type CopyQuestion = {
  /** Newest first. */
  copies: readonly RuntimeRecoveryCandidate[];
  /** Why the tower could not say what it keeps. */
  doubt: string | null;
  answer: (choice: CopyAnswer) => void;
};

/** The same keys already have a wallet somewhere, or nobody can say. Its owner decides before anything opens here. */
export function CopyChoice({ copies, doubt, answer, onBack }: CopyQuestion & { onBack: () => void }) {
  const file = copies.find(copy => copy.source === 'file');
  return (
    <div className="gate">
      <div className="gate-sheet">
        <div className="gate-form fade-in" data-testid="copy-choice">
          <h2>{doubt ? 'The tower gave no clear answer' : file ? 'The tower keeps a newer copy' : 'This wallet already exists'}</h2>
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
