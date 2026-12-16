import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { formEntity } from '../runtime/financial/formation';
import { walletSignerOn } from '../runtime/wallet-signers';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';

const needsGas = (error: string): boolean =>
  /estimateGas|missing revert data|insufficient funds|execution reverted|CALL_EXCEPTION/i.test(error);

export function FormationError({ error }: { error: string }) {
  return (
    <div className="note st-dispute" role="alert">
      <ErrorText message={error} />
      {needsGas(error) ? <Link to="/assets">Add ETH for gas in Manage → Assets</Link> : null}
    </div>
  );
}

export function Formation() {
  const entityId = useApp(state => state.activeEntityId);
  const commandReady = useApp(state => state.commandReady);
  const wallet = useWallet(entityId);
  const env = getEmbeddedEnv();
  const seed = useApp(state => state.activeVaultId ? state.sessionSeeds[state.activeVaultId] : undefined);
  const networks = [...(env?.state.jReplicas.keys() ?? [])];
  const [name, setName] = useState('');
  const [network, setNetwork] = useState(wallet.jurisdiction);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof formEntity>> | null>(null);
  const chosen = network || networks[0] || '';
  const signerId = useMemo(() => env && seed && chosen ? walletSignerOn(env, seed, chosen) : '', [env, seed, chosen]);
  const submit = async () => {
    setBusy(true); setError(''); setResult(null);
    // A self-issued id is the hash of its board: with one signer it is the personal wallet that already exists.
    try { setResult(await formEntity({ name, jurisdiction: chosen, kind: 'numbered', members: [{ name: signerId, weight: 1 }], threshold: 1, signerId })); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      useApp.getState().setLastFailure(message);
    }
    finally { setBusy(false); }
  };
  return <details className="card" data-testid="entity-formation">
    <summary className="caps">Create an entity</summary>
    <p className="note">Keep a business apart from your personal wallet. It has its own accounts, and you alone sign for it.</p>
    {!networks.length ? <p className="note">Connect a network on this device first.</p> : <form onSubmit={event => { event.preventDefault(); if (commandReady) void submit(); }}>
      <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0 }}>
        <label className="field">Name<input className="input" required value={name} onChange={event => setName(event.target.value)} data-testid="formation-name" /></label>
        <label className="field">Network<select className="input" value={chosen} onChange={event => setNetwork(event.target.value)}>{networks.map(value => <option key={value}>{value}</option>)}</select></label>
        <p className="note">Registration gives it an on-chain number and shares, and spends network gas from your signing wallet.</p>
        <button className="btn primary" disabled={!signerId || !commandReady} data-testid="formation-submit">{busy ? 'Creating…' : 'Register on-chain'}</button>
      </fieldset>
    </form>}
    {error && <FormationError error={error} />}
    {result && <div role="status" data-testid="formation-result" data-entity-id={result.entityId}><p>Entity created. Select it in your entity switcher.</p><CopyId value={result.entityId} label="Created entity id" />{result.transactionHash && <p><CopyId value={result.transactionHash} label="Registration transaction" /></p>}</div>}
  </details>;
}
