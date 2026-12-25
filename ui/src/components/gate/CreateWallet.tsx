import type { ReactNode } from 'react';
import { validateInputs } from '../../../../brainvault/src/core/index';
import { customWork, type BrainvaultWork } from '../../runtime/brainvault';
import { WorkLevels, useRoundTime } from './WorkLevels';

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
  onBack: () => void;
  children: ReactNode;
};

export function CreateWallet({ draft, onDraft, defaultShards, restoring, onNode, onSubmit, onBack, children }: Props) {
  const roundMs = useRoundTime(!onNode);
  const work = draftWork(draft, defaultShards);
  const ready = work && validateInputs(draft.name, draft.passphrase, work.factor).valid;
  return (
    <form
      className="gate-form fade-in"
      data-testid="create-wallet"
      onSubmit={event => {
        event.preventDefault();
        if (ready) onSubmit(work);
      }}
    >
      <label className="field">
        <span className="field-label">Name</span>
        <input className="input" data-testid="gate-name" value={draft.name} onChange={event => onDraft({ name: event.target.value })} placeholder="Use a unique name (e.g. email)" autoFocus />
      </label>
      {/* Owner decision: ask once. Repeating the passphrase clutters the form without verifying recovery. */}
      <label className="field">
        <span className="field-label">Passphrase</span>
        <input
          className="input"
          data-testid="gate-passphrase"
          type="password"
          autoComplete={restoring ? 'current-password' : 'new-password'}
          value={draft.passphrase}
          onChange={event => onDraft({ passphrase: event.target.value })}
          placeholder="Use a unique passphrase"
        />
      </label>
      <p className="note">Save your name, passphrase and level for recovery.</p>
      {!restoring && draft.passphrase.length > 0 && draft.passphrase.length < 16 && (
        <p className="note issue" data-testid="gate-weak-passphrase">
          Short passphrases can be guessed offline. Prefer 6–8 random words for real funds.
        </p>
      )}
      <WorkLevels work={work} draft={draft} onDraft={onDraft} roundMs={roundMs} />
      {work?.doNotFund && <p className="note issue">Test only. Do not put money in this wallet.</p>}
      {children}
      <div className="gate-form-actions">
        {!onNode && <button type="button" className="btn quiet" onClick={onBack}>
          Back
        </button>}
        <button type="submit" className="btn primary" data-testid="gate-submit" disabled={!ready}>
          {restoring ? 'Restore wallet' : 'Create wallet'}
        </button>
      </div>
    </form>
  );
}
