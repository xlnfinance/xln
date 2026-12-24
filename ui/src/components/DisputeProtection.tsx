import { getEmbeddedEnv } from '../runtime/adapter';
import { protectionAccounts } from '../runtime/protection';
import { syncProtection, useProtection } from '../runtime/protection-session';
import { ErrorText } from './ErrorText';

export function DisputeProtection({ towers, seed }: { towers: string[]; seed: string | undefined }) {
  const { receipts, busy, errors } = useProtection();
  const accepted = receipts.filter(row => !row.ended).length;
  const env = getEmbeddedEnv();
  const accounts = env && seed ? protectionAccounts(env) : [];
  return (
    <section data-testid="watchtower-coverage-lastresort">
      <h3 className="caps" style={{ marginTop: 20 }}>
        Dispute protection
      </h3>
      <p className="note">
        In the first half of the time to answer a dispute only you can answer. In the second half your tower can do it for
        you. The open wallet sends it new proofs by itself. Press the button again after you open an account or change its
        rules, and when a receipt has ended.
      </p>
      {accounts.length > 0 && (
        <details data-testid="protection-scope">
          <summary>All accounts in this wallet · {accounts.length}</summary>
          {accounts.map(pair => <p className="note mono" key={pair} style={{ overflowWrap: 'anywhere' }}>{pair}</p>)}
        </details>
      )}
      <p className="note" data-testid="protection-state">
        {accepted
          ? `Accounts that a tower protects: ${accepted}`
          : 'No tower protects an account yet'}
        . A receipt says that the tower took the job, not that it has answered a dispute.
      </p>
      <button
        className="btn quiet"
        type="button"
        disabled={busy || !accounts.length || !towers.length}
        onClick={() => void syncProtection({ towers, accounts })}
        data-testid="protection-appoint"
      >
        {busy ? 'Asking the tower…' : receipts.length ? 'Update the protection' : towers.length === 0 ? 'Let the tower answer disputes · add a tower first' : 'Let the tower answer disputes'}
      </button>
      {errors.length ? (
        <div className="note issue" role="alert">
          <ErrorText message={errors.join(' · ')} />
        </div>
      ) : null}
      {receipts.some(row => !row.automaticResponseEnabled) && <p className="note issue" role="alert">One of your towers does not answer disputes by itself now. Keep your wallet online.</p>}
      {receipts.map(row => (
        <details key={`${row.url}:${row.receipt.lookupKey}`} style={{ marginTop: 12 }}>
          <summary>
            {row.ended ? 'Stopped · ' : ''}Account proof #{row.proofNonce} · {row.url}
          </summary>
          <dl className="note" style={{ overflowWrap: 'anywhere' }}>
            <dt>Answers by itself</dt>
            <dd>{row.automaticResponseEnabled ? 'Yes, the tower says' : 'No. A stored receipt alone does not protect you'}</dd>
            <dt>Protected entity</dt>
            <dd className="mono">{row.entityId}</dd>
            <dt>The other side</dt>
            <dd className="mono">{row.counterparty}</dd>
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
      ))}
    </section>
  );
}
