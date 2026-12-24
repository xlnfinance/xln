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
        Only you can respond in the first half. Your tower can help in the second.
        While it is open, this wallet sends updated proofs for accepted accounts, also after a reload.
        New accounts, permission changes and expired receipts require another appointment.
      </p>
      {accounts.length > 0 && (
        <details data-testid="protection-scope">
          <summary>All accounts in this wallet · {accounts.length}</summary>
          {accounts.map(pair => <p className="note mono" key={pair} style={{ overflowWrap: 'anywhere' }}>{pair}</p>)}
        </details>
      )}
      <p className="note" data-testid="protection-state">
        {accepted
          ? `${accepted} account appointment receipts received`
          : 'No account is appointed yet'}
        . A receipt confirms acceptance, not a successful Jurisdiction response.
      </p>
      <button
        className="btn quiet"
        type="button"
        disabled={busy || !accounts.length || !towers.length}
        onClick={() => void syncProtection({ towers, accounts })}
        data-testid="protection-appoint"
      >
        {busy ? 'Appointing…' : receipts.length ? 'Update account protection' : towers.length === 0 ? 'Appoint dispute protection · add a tower first' : 'Appoint dispute protection'}
      </button>
      {errors.length ? (
        <div className="note st-dispute" role="alert">
          <ErrorText message={errors.join(' · ')} />
        </div>
      ) : null}
      {receipts.some(row => !row.automaticResponseEnabled) && <p className="note st-dispute" role="alert">Automatic dispute response is disabled on an appointed tower. Keep your wallet online.</p>}
      {receipts.map(row => (
        <details key={`${row.url}:${row.receipt.lookupKey}`} style={{ marginTop: 12 }}>
          <summary>
            {row.ended ? 'Stopped · ' : ''}Account proof #{row.proofNonce} · {row.url}
          </summary>
          <dl className="note" style={{ overflowWrap: 'anywhere' }}>
            <dt>Automatic response</dt>
            <dd>{row.automaticResponseEnabled ? 'Tower reports response worker enabled' : 'DISABLED on this tower — receipt storage alone does not protect you'}</dd>
            <dt>Watched entity</dt>
            <dd className="mono">{row.entityId}</dd>
            <dt>Counterparty</dt>
            <dd className="mono">{row.counterparty}</dd>
            <dt>Proof hash</dt>
            <dd className="mono">{row.proofHash}</dd>
            <dt>Response window</dt>
            <dd>Final {row.windowSeconds} seconds</dd>
            <dt>Receipt expires</dt>
            <dd>{new Date(row.receipt.expiresAt ?? 0).toLocaleString()}</dd>
            <dt>Backup hash</dt>
            <dd className="mono">{row.receipt.bundleHash}</dd>
            <dt>Accepted at frame</dt>
            <dd>#{row.receipt.height}</dd>
          </dl>
        </details>
      ))}
    </section>
  );
}
