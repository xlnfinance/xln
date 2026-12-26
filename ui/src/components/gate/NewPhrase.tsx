import { useState } from 'react';
import '../../styles/setup.css';

/** Three different words of the paper, in its order. */
function askedPlaces(total: number): number[] {
  const places = new Set<number>();
  while (places.size < 3) places.add(Math.floor(Math.random() * total));
  return [...places].sort((left, right) => left - right);
}

/**
 * The words are shown, then hidden, and three of them are typed back from the paper.
 * They stay in the memory of this page: nothing here copies, saves or logs them.
 */
export function NewPhrase({
  phrase,
  onProved,
  onBack,
  onImportOwn,
}: {
  phrase: string;
  onProved: () => void;
  onBack: () => void;
  onImportOwn?: () => void;
}) {
  const words = phrase.split(' ');
  const [check, setCheck] = useState<{ asked: number[]; wrong: number | null } | null>(null);
  return (
    <form
      className="gate-form fade-in"
      data-testid="new-phrase"
      onSubmit={event => {
        event.preventDefault();
        if (!check) return setCheck({ asked: askedPlaces(words.length), wrong: null });
        const typed = new FormData(event.currentTarget);
        const wrong = check.asked.find(place => String(typed.get(String(place))).trim().toLowerCase() !== words[place]);
        if (wrong === undefined) onProved();
        else setCheck({ ...check, wrong });
      }}
    >
      {check ? (
        <>
          <p className="note">Now type these three words from your paper.</p>
          {check.asked.map((place, index) => (
            <label key={place} className="field">
              <span className="field-label">Word {place + 1}</span>
              <input className="input" name={String(place)} required autoFocus={index === 0}
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
            </label>
          ))}
          {check.wrong !== null && (
            <p className="note issue" role="alert">
              Word {check.wrong + 1} is different. Check your paper, or go back to see the words again.
            </p>
          )}
        </>
      ) : (
        <>
          <p className="note">
            These 24 words are your wallet. Write them on paper in this order. Whoever has them controls your money, and
            nobody can replace them.
          </p>
          <ol className="phrase-words" data-testid="new-phrase-words">
            {words.map((word, place) => <li key={place}>{word}</li>)}
          </ol>
          {onImportOwn && (
            <button type="button" className="btn quiet sm" data-testid="gate-import-own-words" onClick={onImportOwn}>
              Or import my own 12 / 24 words
            </button>
          )}
        </>
      )}
      <div className="gate-form-actions">
        <button type="button" className="btn quiet" onClick={() => (check ? setCheck(null) : onBack())}>Back</button>
        <button type="submit" className="btn primary">{check ? 'Continue' : 'I wrote them down'}</button>
      </div>
    </form>
  );
}
