import { useState } from 'react';
import { buildLendingCloseTx, earlyCloseLoss, lendingCloseEvaluationNow, type HubClockAnchor, type LendingSavings } from '../runtime/financial/lending';
import type { WalletView } from '../runtime/views';
import { sendEntityTxs } from '../runtime/tx';
import { getAdapter } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { amountInputText, formatExactMoney } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { counterpartyFeePolicy } from '../runtime/financial/manage';
import { ReceiveCapacity } from './ReceiveCapacity';

/** True when closing would forfeit interest that was not warned about at render time. */
export const shouldRequireEarlyCloseReconfirm = (
  shownWarning: { endsAt: number; interest: bigint } | null,
  submitWarning: { endsAt: number; interest: bigint } | null,
): boolean =>
  (shownWarning === null || shownWarning.interest <= 0n) &&
  submitWarning !== null &&
  submitWarning.interest > 0n;

/** The bank pays the saver claim through the same bilateral Account. */
export function LendingClose({
  pool,
  wallet,
  bankAheadMs,
  hubClock,
  onSubmitted,
}: {
  pool: LendingSavings;
  wallet: WalletView;
  bankAheadMs?: number | undefined;
  hubClock?: HubClockAnchor | undefined;
  onSubmitted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [reconfirmEarly, setReconfirmEarly] = useState<{ positionId: string; endsAt: number; interest: bigint } | null>(null);
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const account = wallet.accounts.find(entry => entry.counterpartyId === pool.hubEntityId.toLowerCase());
  if (pool.lenderEntityId.toLowerCase() !== wallet.entityId) return null;
  if (pool.status === 'disputed') {
    return (
      <p className="note" role="status" data-testid="lending-savings-disputed">
        A dispute closed this account and settled these savings with it. What the hub could pay is in your reserve. The rest, if any, is there as its debt to you.
      </p>
    );
  }
  if (!account) return null;
  if (pool.status === 'closed') {
    return <p className="note" role="status" data-testid="lending-withdrawal-settled">Withdrawal paid to your account.</p>;
  }
  if (pool.status !== 'open' && pool.status !== 'queued') return null;
  const available = account.tokens.find(token => token.tokenId === pool.tokenId)?.derived.inCapacity ?? 0n;
  const queued = pool.status === 'queued';
  const tokenCatalog = catalogForDepository(
    externalWallet,
    rawCatalog,
    account.doc.state.domain.depositoryAddress,
    account.doc.state.domain.chainId,
  );
  const meta = getTokenMeta(pool.tokenId, tokenCatalog);
  const tokenMetadataVerified = meta.verified === true;
  const formatTariffAmount = (value: bigint) =>
    tokenMetadataVerified ? `${amountInputText(value, meta.decimals)} ${meta.symbol}` : `${value.toString()} base units (Token #${pool.tokenId})`;
  const formatCloseAmount = (value: bigint) =>
    tokenMetadataVerified ? `${formatExactMoney(value, meta.decimals)} ${meta.symbol}` : `${value.toString()} base units (Token #${pool.tokenId})`;
  const tariff = counterpartyFeePolicy(account.doc, account.isLeft, pool.tokenId, Date.now());
  const clockInput = hubClock ?? bankAheadMs;
  const evaluationNow = lendingCloseEvaluationNow(Date.now(), clockInput);
  const renderEarly = queued || account.disputed ? null : earlyCloseLoss(pool, evaluationNow);
  const pendingReconfirm =
    !queued && !account.disputed && reconfirmEarly?.positionId === pool.positionId && evaluationNow < reconfirmEarly.endsAt
      ? { endsAt: reconfirmEarly.endsAt, interest: reconfirmEarly.interest }
      : null;
  const early = renderEarly ?? pendingReconfirm;
  const earlyForfeitsCoupon = early !== null && early.interest > 0n;
  const matureClosePendingClock = earlyForfeitsCoupon && pool.closeAmount > pool.principalAmount;
  const buttonCloseAmount = matureClosePendingClock ? pool.principalAmount : pool.closeAmount;
  const close = async () => {
    if (queued || busy || account.disputed || !wallet.signerId || !commandReady) return;
    const submitEarly = earlyCloseLoss(pool, lendingCloseEvaluationNow(Date.now(), clockInput));
    if (shouldRequireEarlyCloseReconfirm(early, submitEarly) && submitEarly !== null) {
      setReconfirmEarly({ positionId: pool.positionId, ...submitEarly });
      return;
    }
    if (submitEarly === null || submitEarly.interest <= 0n) {
      setReconfirmEarly(null);
    }
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    setBusy(true);
    setSubmitted(false);
    try {
      if (String(useApp.getState().activeEntityId ?? '').trim().toLowerCase() !== wallet.entityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Look again and retry.');
      }
      await sendEntityTxs(wallet.entityId, wallet.signerId, [
        buildLendingCloseTx(pool),
      ], { expectedAdapter: capturedAdapter });
      setReconfirmEarly(null);
      setSubmitted(true);
      onSubmitted();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="stack" style={{ marginBottom: 12 }}>
      {account.disputed ? (
        <p className="note" role="status" data-testid="lending-savings-disputed">
          This account is in dispute, so the hub cannot pay your savings out here. The dispute pays them with the interest earned until it started.
        </p>
      ) : null}
      {queued ? (
        <p className="note" role="status" data-testid="lending-withdrawal-queued">
          Your withdrawal waits. The hub still owes you this amount and pays it when this account has room for it.
          {pool.termId === 'demand' && ' Interest continues at the last signed rate until then, or until that rate ends.'}
        </p>
      ) : submitted ? (
        <p className="note" role="status" data-testid="lending-withdrawal-submitted">Withdrawal asked for.</p>
      ) : null}
      {pool.closeAmount > 0n ? (
        <ReceiveCapacity
          account={account.doc.state}
          ownerEntityId={wallet.entityId}
          signerId={wallet.signerId}
          counterpartyEntityId={account.counterpartyId}
          accountLabel={account.label}
          jurisdiction={wallet.jurisdiction}
          tokenId={pool.tokenId}
          requiredAmount={pool.closeAmount}
          disabled={busy || account.disputed}
        />
      ) : null}
      <p
        className="note"
        data-testid="lending-close-tariff"
        data-policy-version={tariff?.policyVersion}
        data-base={tariff?.baseFee.toString()}
        data-gas={tariff?.gasFee.toString()}
        data-bps={tariff?.liquidityFeeBps.toString()}
      >
        {tariff
          ? `Collateral from ${account.label} costs ${formatTariffAmount(tariff.baseFee)} + ${formatTariffAmount(tariff.gasFee)} for the Jurisdiction + ${Number(tariff.liquidityFeeBps) / 100}% of the amount.`
          : `What ${account.label} asks for collateral is not known. It may not be free.`}{' '}
        You pay that only if your account asks for collateral for this payout. It is taken from your balance.
      </p>
      {earlyForfeitsCoupon && (
        <p className="note" data-testid="lending-early-close">
          {matureClosePendingClock
            ? `The term ends on ${new Date(early.endsAt).toLocaleString()}. Closing before maturity forfeits ${formatCloseAmount(early.interest)} of interest; the timestamp of your first signed Account frame fixes whether you receive ${formatCloseAmount(pool.principalAmount)} or ${formatCloseAmount(pool.closeAmount)} when the hub pays.`
            : `The term ends on ${new Date(early.endsAt).toLocaleString()}. If you close now, you lose ${formatCloseAmount(early.interest)} of interest and get at least ${formatCloseAmount(pool.principalAmount)} back when the hub pays.`}
        </p>
      )}
      {pool.termId === 'demand' && <p className="note">The exact amount is known when the hub confirms. You keep the interest earned. If the hub fails, only collateral brings this money back.</p>}
      {!queued ? (
        <button
          type="button"
          className="btn ghost"
          disabled={busy || account.disputed || !wallet.signerId || !commandReady}
          onClick={() => void close()}
          data-testid="lending-close"
        >
          {busy
            ? 'Asking…'
            : available < pool.closeAmount
              ? `Request withdrawal of ${formatCloseAmount(buttonCloseAmount)}`
              : `Close and receive ${formatCloseAmount(buttonCloseAmount)}`}
        </button>
      ) : null}
    </div>
  );
}
