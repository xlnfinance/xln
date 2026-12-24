import { useEffect, useReducer } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AccountView } from '../runtime/views';

/** A hub that is there answers within seconds. */
const NO_ANSWER_MS = 120_000;
const TICK_MS = 15_000;

/**
 * A hub that is further than this wallet ignores its changes without a word, so the wallet cannot tell that from a hub
 * that is away. It names both, and the way out of each.
 */
export function UnansweredNotice({ accounts, onClose }: {
  accounts: readonly Pick<AccountView, 'counterpartyId' | 'label' | 'disputed' | 'doc'>[];
  onClose?: () => void;
}) {
  const navigate = useNavigate();
  const [, tick] = useReducer((ticks: number) => ticks + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const silent = accounts.filter(({ disputed, doc }) =>
    !disputed && doc.pendingFrame && Date.now() - doc.pendingFrame.timestamp > NO_ANSWER_MS);
  if (silent.length === 0) return null;
  return (
    <section className="notice" role="status" aria-label="No answer from a hub" data-testid="unanswered-notice">
      {silent.map(({ counterpartyId, label }) => (
        <div key={counterpartyId}>
          <p>
            {label} has not confirmed your last change. The balance that it confirmed before is safe. If {label} is offline,
            the change goes through when it is back. If you used this wallet on another device, or restored it from an older
            backup, {label} knows a newer state than this device: load your newest backup, or take the money out through the
            chain.
          </p>
          <button className="btn sm" type="button" onClick={() => navigate('/settings')}>
            Load a newer state
          </button>{' '}
          <button
            className="btn sm"
            type="button"
            onClick={() => (onClose ? onClose() : navigate(`/accounts/${counterpartyId}?close=1`))}
          >
            Take the money out
          </button>
        </div>
      ))}
    </section>
  );
}
