import { Link } from 'react-router-dom';
import { batchItems } from '../PendingBatch';
import { Icon } from '../Icons';
import type { WalletView } from '../../runtime/views';

/** One line that says what waits. Signing, fees and every detail stand on the page of the J-batch. */
export function BatchStrip({ wallet }: { wallet: WalletView }) {
  const state = wallet.frame?.activeEntity?.core?.jBatchState;
  if (!state) return null;
  const draft = batchItems(state.batch, wallet);
  const sent = state.sentBatch ? batchItems(state.sentBatch.batch, wallet) : [];
  // One that the network will never carry out blocks all others, so it is said first.
  const refused = Boolean(state.sentBatch?.terminalFailure);
  const items = draft.length > 0 && !refused ? draft : sent;
  if (items.length === 0) return null;
  const count = `${items.length} ${items.length === 1 ? 'operation' : 'operations'}`;
  const one = items.length === 1;
  return (
    <section className="hold-card home-batch" data-testid="home-batch" aria-label="J-batch">
      <Icon name="batch" size={20} />
      <div>
        <b>{refused ? `${count} of your J-batch did not go through` : items === draft ? `${count} ${one ? 'waits' : 'wait'} in your J-batch` : `${count} on the way to the network`}</b>
        <p className="note">{items.map(item => `${item.act} ${item.how}`).join('. ')}.</p>
      </div>
      <Link className="btn" to="/batch" data-testid="home-batch-open">Open J-batch</Link>
    </section>
  );
}
