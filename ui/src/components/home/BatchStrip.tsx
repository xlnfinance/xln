import { countBatchOps } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { Link } from 'react-router-dom';
import { batchItems, walletBatchState } from '../PendingBatch';
import { Icon } from '../Icons';
import type { WalletView } from '../../runtime/views';

/** One line that says what waits. Signing, fees and every detail stand on the page of the J-batch. */
export function BatchStrip({ wallet }: { wallet: WalletView }) {
  const state = wallet.frame?.activeEntity?.core?.jBatchState;
  if (!state) return null;
  const { mode, signed } = walletBatchState(state);
  if (!mode) return null;
  // A refused batch blocks all others, so it comes first.
  const refused = Boolean(state.sentBatch?.terminalFailure);
  const shown = mode === 'signed' ? signed
    : [state.sentBatch && (refused || mode === 'sent') ? state.sentBatch.batch : state.batch];
  // A collateral row can name several pairs. List all of them under one operation.
  const total = shown.reduce((sum, batch) => sum + countBatchOps(batch), 0);
  const items = shown.flatMap(batch => batchItems(batch, wallet));
  if (items.length === 0) return null;
  const one = total === 1;
  const count = `${total} ${one ? 'operation' : 'operations'}`;
  const title = refused ? `${count} of your J-batch did not go through`
    : mode === 'signed' ? `${count} signed and waiting`
    : mode === 'draft' ? `${count} ${one ? 'waits' : 'wait'} in your J-batch`
    : `${count} on the way to the network`;
  return (
    <section className="hold-card home-batch" data-testid="home-batch" aria-label="J-batch">
      <Icon name="batch" size={20} />
      <div>
        <b>{title}</b>
        <p className="note">{items.map(item => `${item.act} ${item.how}`).join('. ')}.</p>
      </div>
      <Link className="btn" to="/batch" data-testid="home-batch-open">Open J-batch</Link>
    </section>
  );
}
