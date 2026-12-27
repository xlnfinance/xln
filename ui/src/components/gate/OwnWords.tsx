import type { ReactNode } from 'react';
import { useI18n } from '../../i18n/useI18n';
import { EntryActions } from './CreateWallet';
import '../../styles/entry.css';

type Props = {
  phrase: string;
  onPhrase: (phrase: string) => void;
  submit: string;
  onSubmit: () => void;
  /** Makes new words. Only the first page offers it: a person who restores has words already. */
  onGenerate?: (words: 12 | 24) => void;
  onBack?: () => void;
  children?: ReactNode;
};

/** The words of a wallet, pasted or typed. */
export function OwnWords({ phrase, onPhrase, submit, onSubmit, onGenerate, onBack, children }: Props) {
  const { t } = useI18n();
  return (
    <form
      className="gate-form entry-form fade-in"
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="entry-fields">
        <textarea
          aria-label="Recovery phrase"
          rows={4}
          data-testid="gate-phrase"
          value={phrase}
          onChange={event => onPhrase(event.target.value)}
          placeholder="Paste your 12 or 24 words"
          autoFocus
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </div>
      {onGenerate && (
        <p className="entry-generate">
          No words yet? Generate
          <button type="button" aria-label="Generate 12 words" onClick={() => onGenerate(12)}>12</button>
          or
          <button type="button" aria-label="Generate 24 words" onClick={() => onGenerate(24)}>24</button>
        </p>
      )}
      <ul className="entry-tradeoffs" data-testid="gate-mnemonic-pros-cons">
        <li className="pro"><span aria-hidden="true">+</span><span>{t('gate.mnemonicPro')}</span></li>
        <li className="con"><span aria-hidden="true">−</span><span>{t('gate.mnemonicCon')}</span></li>
      </ul>
      {children}
      <EntryActions label={submit} ready={phrase.trim().split(/\s+/).length >= 12} onBack={onBack} />
    </form>
  );
}
