import type { WalletView } from '../../runtime/views';
import { Loading } from '../Loading';
import { Picker } from '../Picker';
import { accountCandidates, counterpartyTerms, existingAccountNote, type OpeningPeer } from './opening-counterparty';

function CounterpartyWarning({ peer }: { peer: OpeningPeer }) {
  const { existingTarget, offline, invitation, target, expectsHub, verifiedHub, targetId, compatibleTarget, peerRead } = peer;
  if (existingTarget) {
    return (
      <p className="note" role="alert" data-testid="open-account-existing">
        {existingAccountNote(existingTarget)}
      </p>
    );
  }
  if (offline) return <p className="note" role="alert">This hub is offline.</p>;
  if (invitation) return null;
  if (target && expectsHub && !verifiedHub) {
    return <p className="note" role="alert">This site lists it as a hub, but its own signed profile does not say so.</p>;
  }
  if (targetId && !compatibleTarget && !peerRead.loading && !peerRead.error) {
    return <p className="note" role="alert">It is on another network, or its network is unknown. Choose one on the network of this wallet.</p>;
  }
  return null;
}

type Props = {
  wallet: WalletView;
  peer: OpeningPeer;
  busy: boolean;
  chooseTarget: (id: string) => void;
  retryInvitation: () => void;
};

export function OpeningCounterparty({ wallet, peer, busy, chooseTarget, retryInvitation }: Props) {
  const { targetId, target, hubs, directory, invitation, review, peerRead, offline } = peer;
  return (
    <>
      {invitation ? (
        <div className="field" data-testid="open-account-invitation">
          <strong>{target?.label || hubs.get(targetId)?.name || 'Hub'} · {wallet.jurisdiction}</strong>
          <span className="mono" style={{ overflowWrap: 'anywhere' }}>{targetId}</span>
          <p className="note">{counterpartyTerms(targetId)}</p>
          <p className="note">Review this hub and your credit limit. Press Open account to send a request from {wallet.name}.</p>
          {directory === null && <Loading label="Checking hub availability…" />}
          {review?.warning && <p className="note" role="alert">{review.warning}</p>}
          {review?.problem && <p className="note" role="alert">{review.problem}</p>}
          {(review?.warning || review?.problem || peerRead.error || offline) && (
            <button type="button" className="btn sm" disabled={directory === null || busy}
              onClick={retryInvitation}>Check again</button>
          )}
        </div>
      ) : (
        <>
          <div className="field">
            <span className="field-label">Hub or person</span>
            {directory === undefined && (
              <span className="note" role="status">
                Hub availability unknown. Showing local profiles.
              </span>
            )}
            <Picker
              label="Hub or person"
              testId="open-account-choice"
              choices={accountCandidates(wallet, hubs)}
              value={targetId || null}
              onChange={chooseTarget}
              disabled={busy}
              placeholder="Choose a hub or a person"
            />
            {directory === null && <Loading label="Checking hub availability…" />}
          </div>
          <div className="field">
            <input
              className="input mono"
              aria-label="Entity ID"
              placeholder="or paste an entity id, 0x…"
              value={targetId}
              disabled={busy}
              onChange={event => chooseTarget(event.target.value.trim().toLowerCase())}
              spellCheck={false}
              data-testid="open-account-target"
            />
          </div>
        </>
      )}
      {peerRead.loading ? (
        <Loading size="line" label="Checking the profile…" />
      ) : null}
      {peerRead.error ? (
        <p className="note" role="alert">
          {peerRead.error}
        </p>
      ) : null}
      <CounterpartyWarning peer={peer} />
    </>
  );
}
