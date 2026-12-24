import { Link } from 'react-router-dom';
import { REAPPOINT } from '../runtime/protection';
import { useProtection } from '../runtime/protection-session';

/** A tower helps while the wallet is closed, so every screen says when it may lack the newest proofs. */
export function ProtectionNotice() {
  const { receipts, errors, retrying } = useProtection();
  const ended = receipts.some(row => row.ended) || errors.includes(REAPPOINT);
  if (!ended && !retrying.length) return null;
  return (
    <section className="notice" role="status" aria-label="Dispute protection" data-testid="protection-notice" data-state={ended ? 'ended' : 'retrying'}>
      <div>
        {ended && (
          <p>
            <strong>Your watchtower no longer gets your newest account proofs.</strong> The rules of an account changed or the
            permission of the tower ended. Your money is safe while this wallet is open, because it answers disputes itself.
            Give the permission again before you close it. <Link to="/sovereignty">Open protection</Link>
          </p>
        )}
        {retrying.length > 0 && (
          <>
            <p>
              <strong>Your watchtower may not answer a dispute for you now.</strong> A tower or a network does not answer, or a
              tower lacks money for the fee. Keep this wallet open until this message disappears. It tries again by itself, and
              it answers disputes itself on every network that answers.
            </p>
            <details>
              <summary>Details</summary>
              <code style={{ overflowWrap: 'anywhere' }}>{retrying.join(' · ')}</code>
            </details>
          </>
        )}
      </div>
    </section>
  );
}
