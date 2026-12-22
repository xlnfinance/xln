import type { ReactNode } from 'react';
import { validateInputs } from '../../../../brainvault/src/core/index';
import { customWork, workLabel, type BrainvaultWork } from '../../runtime/brainvault';
import { WorkLevels, useRoundTime, waitSentence } from './WorkLevels';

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
  onBack: () => void;
  children: ReactNode;
};

export function CreateWallet({ draft, onDraft, defaultShards, restoring, onSubmit, onBack, children }: Props) {
  const roundMs = useRoundTime();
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
        <input className="input" value={draft.name} onChange={event => onDraft({ name: event.target.value })} placeholder="alice" autoFocus />
      </label>
      <label className="field">
        <span className="field-label">Passphrase</span>
        <input
          className="input"
          type="password"
          autoComplete={restoring ? 'current-password' : 'new-password'}
          value={draft.passphrase}
          onChange={event => onDraft({ passphrase: event.target.value })}
          placeholder="Long, and used nowhere else"
        />
      </label>
      <p className="note">Keep your name, passphrase and security level for recovery.</p>
      <p className="note" role="status" data-testid="create-level">
        {work
          ? <><strong>Security level · {workLabel(work)}</strong>. {waitSentence(work, roundMs)}</>
          : 'Enter a level of at least 1 shard and a memory multiplier from 1 to 7.'}
      </p>
      {work?.doNotFund ? <p className="note st-dispute">This level is for tests only. Do not put money in this wallet.</p> : null}
      <WorkLevels work={work} draft={draft} onDraft={onDraft} roundMs={roundMs} />
      {children}
      <div className="gate-form-actions">
        <button type="button" className="btn quiet" onClick={onBack}>
          Back
        </button>
        <button type="submit" className="btn primary" disabled={!ready}>
          {restoring ? 'Restore wallet' : 'Create wallet'}
        </button>
      </div>
    </form>
  );
}
