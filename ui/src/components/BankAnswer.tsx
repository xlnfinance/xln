import { useEffect, useState } from 'react';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import { termLabel, type LendingState } from '../runtime/financial/lending';
import { fetchLendingState } from '../runtime/financial/lending-http';
import { formatAmount } from '../runtime/format';
import { getTokenMeta, type TokenCatalogEntry } from '../runtime/token-meta';

/** Refusals that follow from the terms or the account. Any other reason is what a person at the bank wrote. */
const KNOWN_REASONS: ReadonlyMap<string, string> = new Map([
  ['bank rate exceeds requested maximum', 'The bank charges more than the highest rate you accepted. Raise it and ask again.'],
  ['bank late-interest window exceeds requested maximum', 'The bank changed how long late interest runs. Open the loan again to see the new terms.'],
  ['pending withdrawal takes priority on this Account', 'The bank must first pay out the savings you asked back. Ask again after that.'],
  ['borrower has defaulted or overdue loan', 'You have a loan that is past its date. Repay it first.'],
]);

/** An approval ends by itself and the bank can take it back, so an old answer never promises money that is not there now. */
const answerText = ({ termId, status, reason }: LendingRequest, amount: string, bank: string, stands: boolean): string => {
  const what = termId === 'credit' ? `a credit line of ${amount}` : `a loan of ${amount} for ${termLabel(termId)}`;
  if (status === 'open') return `You asked ${bank} for ${what}. A person at the bank decides. Until then nothing changes and you owe nothing.`;
  if (status === 'refused') return `${bank} refused ${what}. ${KNOWN_REASONS.get(reason) ?? `Reason: ${reason}`} You owe nothing for this request.`;
  if (termId === 'credit') {
    return stands ? `${bank} approved ${what}.`
      : `${bank} approved ${what}, but your line is lower now: the change has not reached this account yet, or the bank lowered it later.`;
  }
  return stands ? `${bank} approved ${what}. Ask for the loan again to receive it. You owe nothing until then.`
    : `${bank} approved ${what}, but that approval has ended. You owe nothing for it. Ask again if you still need the loan.`;
};

/** The answer of the bank to one request. */
export const bankAnswerText = (request: LendingRequest, bank: string, catalog: readonly TokenCatalogEntry[], stands: boolean): string => {
  const meta = getTokenMeta(request.tokenId, catalog);
  const amount = meta.verified === true
    ? `${formatAmount(request.amount, meta.decimals, meta.decimals)} ${meta.symbol}`
    : `${request.amount.toString()} base units (Token #${request.tokenId})`;
  return answerText(request, amount, bank, stands);
};

/** A request that the bank keeps. The core calls it "not-funded" also while a person at the bank still reads it. */
export const keptRequest = (state: LendingState | null, requestId: string): LendingRequest | undefined =>
  state?.requests?.find(request => request.requestId === requestId);

/** What became of a loan request that was just sent. The answer of the bank, once there is one, is the only answer. */
export const loanRequestText = (
  state: LendingState | null,
  request: { id: string; expiresAt: number },
  bankAnswers: boolean,
  answer: (request: LendingRequest) => string,
): string => {
  const kept = keptRequest(state, request.id);
  if (kept) return answer(kept);
  if (!state || state.requestId !== request.id || state.requestStatus === null || state.requestStatus === 'unseen') {
    if (!bankAnswers) return 'The bank does not answer right now, so the result of your request is not known yet. Do not send it again.';
    return Date.now() < request.expiresAt ? 'Waiting for the bank to process your request.'
      : 'The bank did not see your request in time, so it has expired. You owe nothing. You can ask again.';
  }
  if (state.requestStatus === 'not-funded') return 'No loan was funded. The bank must approve the amount and have the money available. You owe nothing.';
  if (state.requestStatus === 'opening') return 'The bank is paying out your loan…';
  return `Loan ${state.requestStatus}. It is listed under Your loans.`;
};

/** What this wallet asked the bank for and what the bank answered. */
export function BankAnswers({ requests, kind, bank, catalog, stands }: {
  requests: readonly LendingRequest[] | undefined;
  kind: 'credit' | 'loan';
  bank: string;
  catalog: readonly TokenCatalogEntry[];
  /** Whether an approval still covers what was asked. */
  stands: (request: LendingRequest) => boolean;
}) {
  const own = (requests ?? []).filter(request => (request.termId === 'credit') === (kind === 'credit'));
  return <>{own.map(request => (
    <p key={request.requestId} className="note" role="status" data-testid="bank-answer" data-status={request.status}>
      {bankAnswerText(request, bank, catalog, stands(request))}
    </p>
  ))}</>;
}

/** The answer to a credit request. The bank commits it without this Account, so it is read from the bank itself. */
export function BankCreditAnswer({ hubEntityId, entityId, tokenId, bank, catalog, line }: {
  hubEntityId: string;
  entityId: string;
  tokenId: number;
  bank: string;
  catalog: readonly TokenCatalogEntry[];
  /** The credit line this Account has now. */
  line: bigint;
}) {
  const key = `${hubEntityId}:${entityId}:${tokenId}`;
  const [read, setRead] = useState<{ key: string; state: LendingState | null } | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const poll = async (): Promise<void> => {
      let state: LendingState | null = null;
      try {
        state = await fetchLendingState({ hubEntityId, userEntityId: entityId, tokenId });
      } catch (cause) {
        console.warn('BANK_ANSWER_UNAVAILABLE', cause);
      }
      if (stopped) return;
      setRead({ key, state });
      timer = window.setTimeout(() => void poll(), 2_000);
    };
    void poll();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [key, hubEntityId, entityId, tokenId]);
  if (read?.key !== key) return null;
  if (!read.state) return <p className="note">The bank cannot be reached, so its answer to an earlier request is not shown here.</p>;
  return <BankAnswers requests={read.state.requests} kind="credit" bank={bank} catalog={catalog} stands={request => line >= request.amount} />;
}
