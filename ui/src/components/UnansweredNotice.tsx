import { useEffect, useReducer } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AccountView } from '../runtime/views';

/** A hub that is there answers within seconds. */
const NO_ANSWER_MS = 120_000;
/** Until the first answer the person sees an empty wallet and may think that the money is gone. */
const NO_FIRST_ANSWER_MS = 20_000;
const TICK_MS = 5_000;
const AND = new Intl.ListFormat('en-US');

/**
 * A hub that is further than this wallet ignores its changes without a word, so the wallet cannot tell that from a hub
 * that is away. It names both, and the way out of each.
 */
export function UnansweredNotice({ accounts, onClose }: {
  accounts: readonly Pick<AccountView, 'counterpartyId' | 'label' | 'disputed' | 'frameHeight' | 'doc'>[];
  onClose?: () => void;
}) {
  const navigate = useNavigate();
  const [, tick] = useReducer((ticks: number) => ticks + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const silent = accounts.filter(({ disputed, frameHeight, doc }) =>
    !disputed && doc.pendingFrame && Date.now() - doc.pendingFrame.timestamp > (frameHeight ? NO_ANSWER_MS : NO_FIRST_ANSWER_MS));
  if (silent.length === 0) return null;
  const unopened = silent.filter(({ frameHeight }) => !frameHeight).map(({ label }) => label);
  return (
    <section className="notice" role="status" aria-label="No answer from a hub" data-testid="unanswered-notice">
      {unopened.length > 0 && (
        <div>
          <p>
            {AND.format(unopened)} {unopened.length > 1 ? 'have' : 'has'} not opened your account yet. A hub that is offline
            opens it when it is back. If you used these keys before, your earlier account and its money are still at the hub,
            and only a backup brings them to this device: your backup file, or the copy at your backup tower.
          </p>
          <button className="btn sm" type="button" onClick={() => navigate('/settings')}>
            Load a backup
          </button>
        </div>
      )}
      {silent.filter(({ frameHeight }) => frameHeight).map(({ counterpartyId, label }) => (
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
