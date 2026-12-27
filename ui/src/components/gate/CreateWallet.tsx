import { useState, type ReactNode } from 'react';
import { validateInputs } from '../../../../brainvault/src/core/index';
import { useI18n } from '../../i18n/useI18n';
import { customWork, type BrainvaultWork } from '../../runtime/brainvault';
import { WorkLevels, useRoundTime } from './WorkLevels';
import '../../styles/entry.css';

/** Everything typed on the form; `shards` stays empty until the person picks a level. */
export type WalletDraft = { name: string; passphrase: string; shards: string; multiplier: string };
export const EMPTY_DRAFT: WalletDraft = { name: '', passphrase: '', shards: '', multiplier: '1' };

function draftWork(draft: WalletDraft, defaultShards: number): BrainvaultWork | null {
  try {
    return customWork(Number(draft.shards || defaultShards), Number(draft.multiplier || '1'));
  } catch {
    return null; // Half-typed numbers are normal here; the form says what is missing.
  }
}

type Props = {
  draft: WalletDraft;
  onDraft: (patch: Partial<WalletDraft>) => void;
  defaultShards: number;
  restoring: boolean;
  onSubmit: (work: BrainvaultWork) => void;
  /** An own node makes the keys. This is its first page, and the speed of this browser says nothing about it. */
  onNode: boolean;
  /** None on the first page, which has nothing to go back to. */
  onBack?: () => void;
  children?: ReactNode;
};

export function CreateWallet({ draft, onDraft, defaultShards, restoring, onNode, onSubmit, onBack, children }: Props) {
  const { t } = useI18n();
  const [started, setStarted] = useState(false);
  const work = draftWork(draft, defaultShards);
  // Skip background Argon2id round measurement on default 1 shard × 1× memory so typing never spawns heavy workers before submit.
  const roundMs = useRoundTime(Boolean((started || draft.name !== '') && !onNode && work && (work.shardCount > 1 || (work.multiplier ?? 1) > 1)));
  const ready = work && validateInputs(draft.name, draft.passphrase, work.factor).valid;
  const start = (): void => setStarted(true);
  return (
    <form
      className="gate-form entry-form fade-in"
      data-testid="create-wallet"
      onPointerDown={start}
      onKeyDown={start}
      onSubmit={event => {
        event.preventDefault();
        if (ready) onSubmit(work);
      }}
    >
      {/* Owner decision: ask once. Repeating the passphrase clutters the form without verifying recovery. */}
      <div className="entry-fields">
        <input
          aria-label="Name"
          data-testid="gate-name"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={draft.name}
          onChange={event => onDraft({ name: event.target.value })}
          placeholder="Name or email"
          autoFocus
        />
        <input
          aria-label="Passphrase"
          data-testid="gate-passphrase"
          type="password"
          autoComplete={restoring ? 'current-password' : 'new-password'}
          value={draft.passphrase}
          onChange={event => onDraft({ passphrase: event.target.value })}
          placeholder="Passphrase"
        />
      </div>
      <WorkLevels work={work} draft={draft} onDraft={onDraft} roundMs={roundMs} onNode={onNode} />
      <ul className="entry-tradeoffs" data-testid="gate-brainwallet-pros-cons">
        <li className="pro"><span aria-hidden="true">+</span><span>{t('gate.brainWalletPro')}</span></li>
        <li className="con"><span aria-hidden="true">−</span><span>{t('gate.brainWalletCon')}</span></li>
      </ul>
      {!restoring && draft.passphrase.length > 0 && draft.passphrase.length < 16 && (
        <p className="note issue" data-testid="gate-weak-passphrase">
          Short passphrases can be guessed offline. Prefer 6–8 random words for real funds.
        </p>
      )}
      {children}
      <EntryActions label={restoring ? 'Restore wallet' : onNode ? 'Create wallet' : 'Open'} ready={Boolean(ready)} onBack={onNode ? undefined : onBack} />
    </form>
  );
}

/** One button across the form. Back stands under it, and only where there is a page to go back to. */
export function EntryActions({ label, ready, onBack }: { label: string; ready: boolean; onBack: (() => void) | undefined }) {
  return (
    <div className="entry-actions">
      <button type="submit" className="btn primary" data-testid="gate-submit" disabled={!ready}>{label}</button>
      {onBack && <button type="button" className="btn quiet" onClick={onBack}>Back</button>}
    </div>
  );
}
