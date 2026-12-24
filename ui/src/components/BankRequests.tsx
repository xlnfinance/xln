import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { EntityTx } from '@xln/core/types/entity-tx';
import type { LendingRequest } from '@xln/core/types/finance/lending';
import { OPEN_REQUESTS_SHOWN } from '@xln/core/books/lend/requests';
import { APPROVAL_DAYS, creditApprovalTx, loanApprovalTx } from '../runtime/financial/bank-approval';
import { termLabel } from '../runtime/financial/lending';
import { fetchLendingState } from '../runtime/financial/lending-http';
import { readSwapAccount } from '../runtime/financial/swap';
import { getAdapter } from '../runtime/adapter';
import { displayEntityName, formatAmount } from '../runtime/format';
import { useSubmission } from '../runtime/hooks';
import { useApp } from '../runtime/store';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs } from '../runtime/tx';
import type { WalletView } from '../runtime/views';
import { ErrorText } from './ErrorText';
import { Identicon } from './Identicon';

async function approvalTx(bankId: string, request: LendingRequest): Promise<EntityTx> {
  const { borrowerEntityId, tokenId, termId } = request;
  const account = await readSwapAccount(bankId, borrowerEntityId);
  if (!account) throw new Error('This borrower has no open account with the bank. Nothing was approved.');
  if (termId === 'credit') return creditApprovalTx(bankId, request, account);
  const lending = await fetchLendingState({ hubEntityId: bankId, userEntityId: borrowerEntityId, tokenId });
  return loanApprovalTx({ ...request, termId }, account.state.jNonce, lending, Date.now());
}

/** The home screen says that borrowers wait; the answers are given on the Lending screen. */
export function BankRequestsNotice({ wallet }: { wallet: WalletView }) {
  const navigate = useNavigate();
  const waiting = wallet.frame?.activeEntity?.core.lendingRequests?.length ?? 0;
  if (waiting === 0) return null;
  return (
    <section className="notice" role="status" aria-label="Requests from borrowers" data-testid="bank-requests-notice">
      Borrowers wait for your answer: {waiting === OPEN_REQUESTS_SHOWN ? `${waiting} or more` : waiting}.{' '}
      <button type="button" className="btn sm" onClick={() => navigate('/lend')}>See the requests</button>
    </section>
  );
}

/** Everything borrowers asked this bank for that only a person can answer. */
export function BankRequests({ wallet }: { wallet: WalletView }) {
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const commandReady = useApp(s => s.commandReady);
  const [answering, setAnswering] = useState<{ key: string; kind: 'approve' | 'refuse' } | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const { busy, submit } = useSubmission<'approve' | 'refuse'>(setError);
  const requests = wallet.frame?.activeEntity?.core.lendingRequests ?? [];
  if (requests.length === 0) return null;
  const jurisdiction = wallet.frame?.activeEntity?.core.config.jurisdiction;
  const catalog = catalogForDepository(externalWallet, rawCatalog, jurisdiction?.depositoryAddress, jurisdiction?.chainId);
  const disabled = busy !== null || !commandReady || !wallet.signerId;

  const answer = (kind: 'approve' | 'refuse', build: () => EntityTx | Promise<EntityTx>): Promise<void> =>
    submit(kind, async () => {
      setError('');
      const adapter = getAdapter();
      if (!adapter) throw new Error('This wallet is not connected yet. Nothing was sent. Try again in a moment.');
      const tx = await build();
      const active = String(useApp.getState().activeEntityId ?? '').trim().toLowerCase();
      if (active !== wallet.entityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Open the bank and answer again.');
      }
      await sendEntityTxs(wallet.entityId, wallet.signerId, [tx], { expectedAdapter: adapter });
      setAnswering(null);
      setReason('');
    });

  return (
    <section className="card" aria-label="Requests from borrowers" data-testid="bank-requests">
      <h3 className="caps">Requests from borrowers</h3>
      {requests.map(request => {
        const { requestId, borrowerEntityId, tokenId, termId } = request;
        // The list changes while the officer reads it, and the borrower writes it: only the second press signs, and
        // only for this request. Another amount is another request id; two borrowers can send the same id.
        const key = `${borrowerEntityId}:${requestId}`;
        const step = answering?.key === key ? answering.kind : null;
        const meta = getTokenMeta(tokenId, catalog);
        const verified = meta.verified === true;
        const amount = verified
          ? `${formatAmount(request.amount, meta.decimals, meta.decimals)} ${meta.symbol}`
          : `${request.amount.toString()} base units (Token #${tokenId})`;
        return (
          <div key={key} data-testid="bank-request" data-borrower={borrowerEntityId}>
            <p>
              <strong className="identity"><Identicon id={borrowerEntityId} size="line" />{displayEntityName(wallet.names, borrowerEntityId, true)}</strong> asks for{' '}
              {termId === 'credit' ? `a credit line of ${amount}, without an end date` : `a loan of ${amount} for ${termLabel(termId)}`}.
              {' '}Asked {new Date(request.createdAt).toLocaleString()}.
            </p>
            {step === 'refuse' ? (
              <>
                <label className="field">
                  <span className="field-label">Why not? The borrower reads this, and others can too. Write nothing private.</span>
                  <input className="input" value={reason} maxLength={280} onChange={event => setReason(event.target.value)} data-testid="bank-refuse-reason" />
                </label>
                <div className="field-row">
                  <button type="button" className="btn primary" disabled={disabled || !reason.trim()} data-testid="bank-refuse-send"
                    onClick={() => void answer('refuse', () => ({ type: 'lendingRefuse', data: { borrowerEntityId, requestId, reason: reason.trim() } }))}>
                    Send refusal
                  </button>
                  <button type="button" className="btn" disabled={busy !== null} onClick={() => setAnswering(null)}>Back</button>
                </div>
              </>
            ) : step === 'approve' ? (
              <div className="field-row">
                <button type="button" className="btn" disabled={busy !== null} onClick={() => setAnswering(null)}>Back</button>
                <button type="button" className="btn primary" disabled={disabled || !verified} data-testid="bank-approve-send"
                  onClick={() => void answer('approve', () => approvalTx(wallet.entityId, request))}>
                  Approve {amount}
                </button>
              </div>
            ) : (
              <div className="field-row">
                <button type="button" className="btn primary" disabled={disabled || !verified} data-testid="bank-request-approve"
                  onClick={() => setAnswering({ key, kind: 'approve' })}>
                  Approve
                </button>
                <button type="button" className="btn" disabled={disabled} data-testid="bank-request-refuse"
                  onClick={() => { setAnswering({ key, kind: 'refuse' }); setReason(''); }}>
                  Refuse
                </button>
              </div>
            )}
          </div>
        );
      })}
      {requests.length === OPEN_REQUESTS_SHOWN && <p className="note">These have waited longest. More appear as you answer.</p>}
      <p className="note">
        An approved credit line starts at once: the borrower can spend that much of the bank's money without a guarantee.
        An approved loan is paid when the borrower asks again within {APPROVAL_DAYS} days, at the rate the bank publishes.
      </p>
      {error && <div role="alert"><ErrorText message={error} /></div>}
    </section>
  );
}
