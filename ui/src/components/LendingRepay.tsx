import { useState } from 'react';
import { buildLendingRepayTx, isLendingLoanRepayable, type LendingLoan } from '../runtime/financial/lending';
import type { WalletView } from '../runtime/views';
import { parseAmount } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { sendEntityTxs } from '../runtime/tx';
import { getAdapter } from '../runtime/adapter';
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
  const [busy, setBusy] = useState(false);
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
  const baseDisabled = busy || !wallet.signerId || !commandReady;
  const inputDisabled = baseDisabled || (!tokenMetadataVerified && !isPartial);
  const buttonDisabled = baseDisabled || (isPartial && !tokenMetadataVerified);
  const repay = async () => {
    if (buttonDisabled) return;
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    setBusy(true);
    try {
      const liveState = useApp.getState();
      if (String(liveState.activeEntityId ?? '').trim().toLowerCase() !== wallet.entityId.toLowerCase()) {
        throw new Error('Active entity changed before repayment. Review and retry.');
      }
      if (isPartial) {
        const latestMeta = getTokenMeta(
          loan.tokenId,
          catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId),
        );
        if (!latestMeta.verified || latestMeta.decimals !== meta.decimals || latestMeta.symbol !== meta.symbol) {
          throw new Error('Token metadata changed while preparing repayment. Review the updated amount before confirming.');
        }
      }
      const maximum = isPartial ? parseAmount(amount, meta.decimals) : undefined;
      await sendEntityTxs(wallet.entityId, wallet.signerId, [buildLendingRepayTx(loan, wallet.entityId, maximum)], {
        expectedAdapter: capturedAdapter,
      });
      setAmount('');
      toast('Repayment sent');
      onSubmitted();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack">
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
      <p className="note">Interest first, then principal. Leave blank to repay the full balance.</p>
      {!tokenMetadataVerified && <p className="note" role="alert">Token metadata unavailable from Depository for token #{loan.tokenId}. Blank amount repays full loan using committed terms.</p>}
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
