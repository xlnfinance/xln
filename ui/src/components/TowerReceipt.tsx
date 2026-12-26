import { getEmbeddedEnv } from '../runtime/adapter';
import { gossipProfile } from '../runtime/financial/roles';
import { shortId } from '../runtime/format';
import { findReplicaState } from '../runtime/hosted';
import type { ProtectionReceipt } from '../runtime/protection';
import { EntityMark } from './Marks';

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Two towers may hold the same Account, so the state names the tower. */
const stateOf = ({ ended, automaticResponseEnabled, url }: ProtectionReceipt): string => {
  const host = hostOf(url);
  return ended ? `${host} has stopped: press Update the protection`
    : automaticResponseEnabled ? `${host} can answer a dispute for you`
      : `${host} holds the proof but does not answer by itself`;
};

/** One Account that a tower took: who is on the other side, on which network, and whether the tower would answer. */
export function TowerReceipt({ row }: { row: ProtectionReceipt }) {
  const env = getEmbeddedEnv();
  const network = env ? findReplicaState(env, row.entityId)?.state.config.jurisdiction?.name : undefined;
  const profile = gossipProfile(row.counterparty);
  return (
    <details className="tower-receipt" data-testid="protection-receipt">
      <summary>
        <EntityMark id={row.counterparty} network={network} />
        <span>
          <b>{profile?.name || shortId(row.counterparty)}</b>
          {network ? <span className="note">{network}</span> : null}
          <span className="note">{stateOf(row)}</span>
        </span>
      </summary>
      <dl className="note">
        <dt>Tower</dt>
        <dd>{row.url}</dd>
        <dt>Answers by itself</dt>
        <dd>{row.automaticResponseEnabled ? 'Yes, the tower says' : 'No. A stored receipt alone does not protect you'}</dd>
        <dt>Protected entity</dt>
        <dd className="mono">{row.entityId}</dd>
        <dt>The other side</dt>
        <dd className="mono">{row.counterparty}</dd>
        <dt>Account proof</dt>
        <dd>#{row.proofNonce}</dd>
        <dt>Proof hash</dt>
        <dd className="mono">{row.proofHash}</dd>
        <dt>The tower may answer</dt>
        <dd>In the last {row.windowSeconds} seconds</dd>
        <dt>Receipt ends</dt>
        <dd>{new Date(row.receipt.expiresAt ?? 0).toLocaleString()}</dd>
        <dt>Backup hash</dt>
        <dd className="mono">{row.receipt.bundleHash}</dd>
        <dt>Taken at state</dt>
        <dd>#{row.receipt.height}</dd>
      </dl>
    </details>
  );
}
