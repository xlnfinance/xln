import { fetchLendingState } from '../runtime/financial/lending-http';
import { useCallback, useEffect, useState } from 'react';
import { useApp } from '../runtime/store';
import { sameDisputeEpoch } from '@xln/core/books/lend/policy';
import { normalizeInterestBps } from '@xln/core/books/lend/state';
import type { EntityTx } from '@xln/core/types/entity-tx';
import type { WalletView } from '../runtime/views';
import { LENDING_TERMS, type LendingState, type TermId } from '../runtime/financial/lending';
import { formatAmount, parseAmount } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { getAdapter } from '../runtime/adapter';
import { sendEntityTxs } from '../runtime/tx';
import { ErrorText } from './ErrorText';

/** These controls submit ordinary authenticated bank Entity commands. */
export function BankLendingPolicy({ wallet }: { wallet: WalletView }) {
  const [borrowerId, setBorrowerId] = useState('');
  const commandReady = useApp(s => s.commandReady);
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const [tokenId, setTokenId] = useState(1);
  const [termId, setTermId] = useState<TermId>('1d');
  const [saverRate, setSaverRate] = useState('100');
  const [loanRate, setLoanRate] = useState('200');
  const [lateHours, setLateHours] = useState('24');
  const [principal, setPrincipal] = useState('');
  const [validHours, setValidHours] = useState('24');
  const [state, setState] = useState<LendingState | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const account = wallet.accounts.find(value => value.counterpartyId === borrowerId);
  const depositoryAddress = account?.doc.state.domain.depositoryAddress ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.depositoryAddress;
  const chainId = account?.doc.state.domain.chainId ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
  const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress, chainId);
  const meta = getTokenMeta(tokenId, tokenCatalog);
  const tokenMetadataVerified = meta.verified === true;
  const canSubmit = Boolean(account && !account.disputed && account.doc.state.deltas.has(tokenId) && wallet.signerId);
  const terms = account ? state?.terms.find(value => value.tokenId === tokenId && value.termId === termId
    && value.chainId === account.doc.state.domain.chainId && value.depositoryAddress === account.doc.state.domain.depositoryAddress) : undefined;
  const facility = state?.facilities.find(value => value.borrowerEntityId === borrowerId && value.tokenId === tokenId && value.termId === termId);
  const refresh = useCallback(async () => {
    if (!borrowerId) return;
    try {
      setState(await fetchLendingState({ hubEntityId: wallet.entityId, userEntityId: borrowerId, tokenId }));
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }, [borrowerId, tokenId, wallet.entityId]);
  useEffect(() => { void refresh(); }, [refresh, wallet.frameHeight]);

  const submit = async (action: 'terms' | 'withdraw' | 'approve' | 'revoke') => {
    if (!account || !canSubmit) return;
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    setBusy(true);
    setError('');
    try {
      const liveState = useApp.getState();
      if (String(liveState.activeEntityId ?? '').trim().toLowerCase() !== wallet.entityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Look again and retry.');
      }
      if (action === 'withdraw') {
        // Expire committed policy independently of unfinished form edits.
        await sendEntityTxs(wallet.entityId, wallet.signerId, [{ type: 'lendingSetTerms', data: {
          ...(terms ?? { ...account.doc.state.domain, tokenId, termId,
            savingsInterestBps: 0, loanInterestBps: 0, loanLateMs: 0 }), expiresAt: 0,
        } }], { expectedAdapter: capturedAdapter });
        setNotice('Sent. The signed terms appear below.');
        void refresh();
        return;
      }
      if (action === 'revoke') {
        // Revoke new draws independently of unfinished rate or duration edits.
        await sendEntityTxs(wallet.entityId, wallet.signerId, [{ type: 'lendingApprove', data: {
          borrowerEntityId: borrowerId, tokenId, termId, maxPrincipal: 0n, expiresAt: 0,
        } }], { expectedAdapter: capturedAdapter });
        setNotice('Sent. The signed terms appear below.');
        void refresh();
        return;
      }
      const hours = Number(validHours);
      const expiresAt = Date.now() + hours * 3_600_000;
      if (!Number.isFinite(hours) || hours <= 0 || !Number.isSafeInteger(expiresAt)) throw new Error('Enter for how many hours it is valid.');
      const loanLateMs = termId === 'demand' ? 0 : Number(lateHours) * 3_600_000;
      if (termId !== 'demand' && (!lateHours.trim() || !Number.isSafeInteger(loanLateMs) || loanLateMs < 0)) throw new Error('Enter the hours of late interest, zero or more.');
      if (action === 'approve') {
        if (!tokenMetadataVerified) throw new Error(`LENDING_TOKEN_METADATA_REQUIRED:${tokenId}`);
        const latestMeta = getTokenMeta(tokenId, catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId));
        if (!latestMeta.verified || latestMeta.decimals !== meta.decimals || latestMeta.symbol !== meta.symbol) {
          throw new Error('The currency changed meanwhile. Look at the amount again.');
        }
      }
      const maxPrincipal = action === 'approve' ? parseAmount(principal, meta.decimals) : 0n;
      if (action === 'approve' && maxPrincipal <= 0n) throw new Error('Enter an amount above zero.');
      const tx: EntityTx = action === 'terms' ? { type: 'lendingSetTerms', data: {
        ...account.doc.state.domain, tokenId, termId, expiresAt,
        loanLateMs, savingsInterestBps: normalizeInterestBps(saverRate), loanInterestBps: termId === 'demand' ? 0 : normalizeInterestBps(loanRate),
      } } : { type: 'lendingApprove', data: {
        borrowerEntityId: borrowerId, tokenId, termId, maxPrincipal, expiresAt, expectedJNonce: account.doc.state.jNonce,
      } };
      await sendEntityTxs(wallet.entityId, wallet.signerId, [tx], { expectedAdapter: capturedAdapter });
      setNotice('Sent. The signed terms appear below.');
      void refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };

  return <details className="disclosure" data-testid="bank-lending-policy">
    <summary>Bank administration</summary>
    <p className="note">Publish your rates for savings and loans, then approve borrowers one by one. An approval does not raise the credit limit of the account. Stopping it does not cancel loans that exist.</p>
    <label className="field"><span className="field-label">Account</span>
      <select className="input" value={borrowerId} onChange={event => { setBorrowerId(event.target.value); setTokenId(wallet.accounts.find(value => value.counterpartyId === event.target.value)?.tokens[0]?.tokenId ?? 0); setState(null); }} data-testid="bank-borrower">
        <option value="">Choose an account</option>
        {wallet.accounts.map(value => <option key={value.counterpartyId} value={value.counterpartyId}>{value.label} · {value.counterpartyId.slice(0, 14)}</option>)}
      </select>
    </label>
    <label className="field"><span className="field-label">Asset</span>
      <select className="input" value={tokenId} onChange={event => { setTokenId(Number(event.target.value)); setState(null); }} data-testid="bank-token">
        {account?.tokens.map(value => {
          const tokenMeta = getTokenMeta(value.tokenId, tokenCatalog);
          return <option key={value.tokenId} value={value.tokenId}>{tokenMeta.verified ? tokenMeta.symbol : `Token #${value.tokenId}`}</option>;
        })}
      </select>
    </label>
    <p className="note">{account ? `Network ${account.doc.state.domain.chainId} · ${account.doc.state.domain.depositoryAddress}` : 'Choose the account whose currency and network you want to set up.'}</p>
    <div className="mode-grid">{LENDING_TERMS.map(value => <button key={value.id} type="button" className={`mode-card${termId === value.id ? ' active' : ''}`} onClick={() => { setTermId(value.id); if (value.id === 'demand') setValidHours('8760'); }} data-testid={`bank-term-${value.id}`}>{value.label}</button>)}</div>
    <label className="field"><span className="field-label">{termId === 'demand' ? 'Savings interest per year · 100 is 1%' : 'Savings interest for the term · 100 is 1%'}</span><input className="input" value={saverRate} onChange={event => setSaverRate(event.target.value)} data-testid="bank-savings-rate" /></label>
    {termId !== 'demand' && <>
    <label className="field"><span className="field-label">Loan interest for the term · 100 is 1%</span><input className="input" value={loanRate} onChange={event => setLoanRate(event.target.value)} data-testid="bank-loan-rate" /></label>
    <label className="field"><span className="field-label">Late interest of a loan ends · hours after the due date</span><input className="input" value={lateHours} onChange={event => setLateHours(event.target.value)} data-testid="bank-late-hours" /></label>
    <p className="note">Until then a late loan keeps its normal rate as simple interest. Zero stops interest on the due date. Loans that exist keep their signed terms.</p>
    </>}
    <label className="field"><span className="field-label">New offers and renewals valid for · hours</span><input className="input" value={validHours} onChange={event => setValidHours(event.target.value)} data-testid="bank-valid-hours" /></label>
    <div className="field-row">
      <button type="button" className="btn" disabled={!canSubmit || busy || !commandReady} onClick={() => void submit('terms')} data-testid="bank-publish-rates">Publish bank rates</button>
      <button type="button" className="btn" disabled={!canSubmit || busy || !commandReady} onClick={() => void submit('withdraw')} data-testid="bank-not-lending">Stop this offer</button>
    </div>
    <p className="note">Stopping means no new savings and loans in this currency and term. Those that exist keep their signed terms.</p>
    {termId === 'demand' && <p className="note">A new rate counts from now on. Interest already earned never changes. An account that is online takes the new rate before its signed one ends, if its owner accepted that much risk. Withdrawals that wait keep their rate.</p>}
    {terms && <p className="note" data-testid="bank-committed-rates">Signed rates: savings {(terms.savingsInterestBps / 100).toFixed(2)}% {termId === 'demand' ? 'per year.' : `· loans ${(terms.loanInterestBps / 100).toFixed(2)}% per term. Late interest ends ${terms.loanLateMs / 3_600_000} hours after the due date.`} {terms.expiresAt <= Date.now() ? 'Not offered now.' : `Valid until ${new Date(terms.expiresAt).toLocaleString()}`}</p>}
    {termId !== 'demand' && <>
    <label className="field"><span className="field-label">The most this borrower may borrow · {tokenMetadataVerified ? meta.symbol : `Token #${tokenId}`}</span><input className="input" value={principal} disabled={busy || !tokenMetadataVerified} onChange={event => setPrincipal(event.target.value)} data-testid="bank-facility-principal" /></label>
    {!tokenMetadataVerified && <p className="note" role="alert">The network has not confirmed this currency yet. Try again in a moment.</p>}
    <div className="field-row">
      <button type="button" className="btn primary" disabled={!canSubmit || busy || !principal.trim() || !commandReady || !tokenMetadataVerified} onClick={() => void submit('approve')} data-testid="bank-approve">Approve this borrower</button>
      <button type="button" className="btn" disabled={!canSubmit || busy || !commandReady} onClick={() => void submit('revoke')} data-testid="bank-revoke">Stop new loans to them</button>
    </div>
    {facility && <p className="note" data-testid="bank-committed-facility">May borrow up to {tokenMetadataVerified ? `${formatAmount(facility.maxPrincipal, meta.decimals, meta.decimals)} ${meta.symbol}` : `${facility.maxPrincipal.toString()} base units (Token #${tokenId})`}. {facility.maxPrincipal === 0n ? 'No new loans.' : facility.expiresAt <= Date.now() || !account || !sameDisputeEpoch(facility.jNonce, account.doc.state.jNonce) ? 'The approval has ended.' : `Valid until ${new Date(facility.expiresAt).toLocaleString()}`}</p>}
    </>}
    {notice && <p role="status">{notice}</p>}
    {error && <div role="alert"><ErrorText message={error} /></div>}
  </details>;
}
