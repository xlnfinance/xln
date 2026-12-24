import { Link, useLocation } from 'react-router-dom';
import { buildPendingBatchState } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { PageHead } from '../components/PageHead';
import { BatchStarts, PendingBatch } from '../components/PendingBatch';
import { Icon } from '../components/Icons';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';

/** What waits for a signature or for the network, and nothing else. */
export function Batch() {
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const { state } = useLocation() as { state: { payment?: string } | null };
  // The other side signs a move out of an Account first, so it cannot be in the J-batch yet.
  const unsigned = wallet.accounts.filter(account => account.settlement === 'awaiting_them' || account.dispute === 'preparing');
  const { mode } = buildPendingBatchState(wallet.frame?.activeEntity?.core?.jBatchState);
  return (
    <div className="screen fade-in">
      <PageHead title="J-batch" sub={`Operations for ${wallet.jurisdiction || 'the network'} gather here. Nothing moves until you sign.`} />
      {state?.payment ? (
        <div className="card">
          <p className="note">Your payment stays saved. Go on with it when the money is in the Account.</p>
          <Link className="btn" to={state.payment} data-testid="batch-payment">Back to your payment</Link>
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
          <h3>Nothing waits. Start with</h3>
          <BatchStarts />
          <Link to="/activity">Earlier operations</Link>
        </div>
      )}
    </div>
  );
}
