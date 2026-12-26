import { Link, useLocation } from 'react-router-dom';
import { buildPendingBatchState } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { PageHead } from '../components/PageHead';
import { BatchStarts, PendingBatch } from '../components/PendingBatch';
import { Icon } from '../components/Icons';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { useI18n } from '../i18n/useI18n';

/** What waits for a signature or for the network, and nothing else. */
export function Batch() {
  const { t } = useI18n();
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const { state } = useLocation() as { state: { payment?: string } | null };
  // The other side signs a move out of an Account first, so it cannot be in the J-batch yet.
  const unsigned = wallet.accounts.filter(account => account.settlement === 'awaiting_them' || account.dispute === 'preparing');
  const { mode } = buildPendingBatchState(wallet.frame?.activeEntity?.core?.jBatchState);
  return (
    <div className="screen fade-in">
      <PageHead title={t('batch.title')} sub={`Operations for ${wallet.jurisdiction || 'this Jurisdiction'} wait here for your signature.`} />
      {state?.payment ? (
        <div className="card">
          <p className="note">{t('batch.paymentStaysSaved')}</p>
          <Link className="btn" to={state.payment} data-testid="batch-payment">{t('batch.backToPayment')}</Link>
        </div>
      ) : null}
      {unsigned.map(account => (
        <Link key={account.counterpartyId} className="card batch-waits" to={`/accounts/${account.counterpartyId}`} data-testid="batch-unsigned">
          <span>
            {account.dispute === 'preparing'
              ? `Your open orders with ${account.label} are being withdrawn. Then the dispute appears here for your signature.`
              : `${account.label} has to sign your move out of the Account first. Then it appears here for your signature.`}
          </span>
          <Icon name="chevronRight" size={14} />
        </Link>
      ))}
      <PendingBatch key={wallet.entityId} wallet={wallet} />
      {mode ? null : (
        <div className="card" data-testid="batch-empty">
          <h3>{t('batch.nothingWaits')}</h3>
          <p className="note" style={{ marginBottom: 8 }}>{t('batch.whatYouCanDo')}</p>
          <BatchStarts />
          <Link to="/activity" style={{ display: 'inline-block', marginTop: 12 }}>{t('batch.earlierOperations')}</Link>
        </div>
      )}
    </div>
  );
}
