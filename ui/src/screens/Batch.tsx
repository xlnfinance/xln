import { Link } from 'react-router-dom';
import { buildPendingBatchState } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { MANAGE, PageHead } from '../components/PageHead';
import { PendingBatch } from '../components/PendingBatch';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';

/** What waits for a signature or for the network, and nothing else. */
export function Batch() {
  const wallet = useWallet(useApp(s => s.activeEntityId));
  const { mode } = buildPendingBatchState(wallet.frame?.activeEntity?.core?.jBatchState);
  return (
    <div className="screen fade-in">
      <PageHead title="Batch" parent={MANAGE} sub="Operations that go to the network together, in one transaction." />
      <PendingBatch wallet={wallet} />
      {mode ? null : (
        <div className="card" data-testid="batch-empty">
          <h3 className="caps">Nothing waits</h3>
          <p className="note">When you move money or start a dispute, the operation waits here until you sign it.</p>
          <div className="batch-actions">
            <Link className="btn" to="/move">Move money</Link>
            <Link className="btn" to="/activity">Earlier operations</Link>
          </div>
        </div>
      )}
    </div>
  );
}
