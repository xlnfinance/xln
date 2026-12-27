import { useState } from 'react';
import { buildLendingRepayTx, isLendingLoanRepayable, type LendingLoan } from '../runtime/financial/lending';
import type { WalletView } from '../runtime/views';
import { parseAmount } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs } from '../runtime/tx';
import { getAdapter } from '../runtime/adapter';
import { useSubmission } from '../runtime/hooks';
import { useApp } from '../runtime/store';

export function LendingRepay({
  loan,
  wallet,
  onSubmitted,
}: {
  loan: LendingLoan;
  wallet: WalletView;
  onSubmitted: () => void;
}) {
  const [amount, setAmount] = useState('');
  const { busy, submit } = useSubmission<'repay'>();
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  if (!isLendingLoanRepayable(loan)) return null;
  const account = wallet.accounts.find(entry => entry.counterpartyId === loan.hubEntityId.toLowerCase());
  const depositoryAddress = account?.doc.state.domain.depositoryAddress ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.depositoryAddress;
  const chainId = account?.doc.state.domain.chainId ?? wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
  const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress, chainId);
  const meta = getTokenMeta(loan.tokenId, tokenCatalog);
  const tokenMetadataVerified = meta.verified === true;
  const isPartial = amount.trim().length > 0;
  const disputed = Boolean(account?.disputed);
  const baseDisabled = busy !== null || disputed || !wallet.signerId || !commandReady;
  const inputDisabled = baseDisabled || (!tokenMetadataVerified && !isPartial);
  const buttonDisabled = baseDisabled || (isPartial && !tokenMetadataVerified);
  const repay = async () => {
    if (buttonDisabled) return;
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    await submit('repay', async () => {
      const liveState = useApp.getState();
      if (String(liveState.activeEntityId ?? '').trim().toLowerCase() !== wallet.entityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Look again and retry.');
      }
      if (isPartial) {
        const latestMeta = getTokenMeta(
          loan.tokenId,
          catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId),
        );
        if (!latestMeta.verified || latestMeta.decimals !== meta.decimals || latestMeta.symbol !== meta.symbol) {
          throw new Error('The currency changed meanwhile. Look at the amount again.');
        }
      }
      const maximum = isPartial ? parseAmount(amount, meta.decimals) : undefined;
      await sendEntityTxs(wallet.entityId, wallet.signerId, [buildLendingRepayTx(loan, wallet.entityId, maximum)], {
        expectedAdapter: capturedAdapter,
      });
      setAmount('');
      toast('Repayment sent');
      onSubmitted();
    });
  };
  return (
    <div className="stack">
      {disputed ? (
        <p className="note" role="status" data-testid="lending-repay-disputed">
          This account is in dispute, so repayment is paused here. The dispute settles the loan.
        </p>
      ) : null}
      <label className="field">
        <span className="field-label">Repayment amount · {tokenMetadataVerified ? meta.symbol : `Token #${loan.tokenId}`}</span>
        <input
          className="input"
          inputMode="decimal"
          placeholder="Full balance"
          value={amount}
          disabled={inputDisabled}
          onChange={event => setAmount(event.target.value)}
          data-testid="lending-repay-amount"
        />
      </label>
      <p className="note">It pays the interest first, then the loan. Leave it empty to repay everything.</p>
      {!tokenMetadataVerified && <p className="note" role="alert">The Jurisdiction has not confirmed this currency yet. Leave the amount empty to repay the whole loan.</p>}
      <button
        type="button"
        className="btn ghost sm"
        disabled={buttonDisabled}
        onClick={() => void repay()}
        data-testid="lending-repay"
      >
        {busy ? 'Sending…' : 'Repay'}
      </button>
    </div>
  );
}
