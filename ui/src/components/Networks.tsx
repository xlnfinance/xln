import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { getEmbeddedEnv } from '../runtime/adapter';
import { CONTRACT_FIELDS, connectNetwork, replaceNetworkRpc, type NetworkDraft } from '../runtime/network';
import { useApp } from '../runtime/store';
import { NetworkRpcControls } from './NetworkRpcControls';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';
import { JurisdictionSyncBar, resolveJurisdictionSync } from './JurisdictionSyncBar';

const INITIAL: NetworkDraft = {
  name: '',
  rpc: '',
  chainId: '',
  ticker: 'ETH',
  blockTimeMs: '12000',
  deploymentBlock: '',
  contracts: { depository: '', entityRegistry: '', account: '', clauseEvaluator: '' },
};
const LABELS: Record<keyof Omit<NetworkDraft, 'contracts'>, string> = {
  name: 'Name',
  rpc: 'RPC address',
  chainId: 'Chain ID',
  ticker: 'Currency, for example ETH',
  blockTimeMs: 'Block time (ms)',
  deploymentBlock: 'Block in which EntityRegistry was deployed',
};

export function NetworkRpc({
  name,
  published,
  onReplaced,
}: {
  name: string;
  published: string;
  onReplaced?: () => void;
}) {
  const env = getEmbeddedEnv();
  const network = env?.state.jReplicas.get(name);
  const active =
    env && network
      ? (env.infrastructure?.trustedJurisdictionRpcUrls?.get(getJurisdictionIdentityRef(network).toLowerCase()) ??
        published)
      : published;
  return (
    <NetworkRpcControls
      name={name}
      active={active}
      watcherReceiptCommitment={network?.watcherReceiptCommitment}
      onReplace={async rpc => {
        await replaceNetworkRpc(name, rpc);
        onReplaced?.();
      }}
    />
  );
}

export function Networks() {
  const location = useLocation();
  const reviewRpcs = location.hash === '#networks';
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!reviewRpcs || !panel.current) return;
    panel.current.open = true;
    for (const row of panel.current.querySelectorAll<HTMLDetailsElement>('details[data-chain-id]')) {
      row.open = true;
    }
    panel.current.querySelector('summary')?.focus();
    panel.current.scrollIntoView({ block: 'start' });
  }, [reviewRpcs, location.key]);
  useApp(state => state.height);
  const syncViews = useApp(state => state.chainSync);
  const [draft, setDraft] = useState(INITIAL);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const env = getEmbeddedEnv();
  const submit = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await connectNetwork(draft);
      setNotice({
        error: false,
        text: `${draft.name.trim()} connected. Create or select an entity on this network to use it.`,
      });
      setDraft(INITIAL);
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <details id="networks" ref={panel} data-testid="settings-networks">
      <summary>Networks</summary>
      {!env ? (
        <p className="note">You change networks on the machine where this wallet runs.</p>
      ) : (
        <>
          {[...env.state.jReplicas.entries()].map(([name, network]) => {
            const head = Number(network.blockNumber ?? 0n);
            const replicaRoots = [...env.state.eReplicas.values()]
              .filter(r => r.state.config.jurisdiction?.name === name)
              .map(r => Number(r.state.lastFinalizedJHeight ?? 0));
            const finalizedRoot = replicaRoots.length > 0 ? Math.min(...replicaRoots) : undefined;
            const resolved = resolveJurisdictionSync(name, head, finalizedRoot, syncViews);
            return (
            <details
              key={name}
              data-chain-id={network.chainId}
              open={reviewRpcs || undefined}
              data-testid={`network-row-${name}`}
            >
              <summary>
                {name} · chain {network.chainId}
              </summary>
              <JurisdictionSyncBar
                name={name}
                {...resolved}
                testId={`network-sync-${name}`}
              />
              <p className="note">
                Depository{' '}
                {network.contracts?.depository ? (
                  <CopyId value={network.contracts.depository} label="Depository" />
                ) : (
                  'not set'
                )}
              </p>
              <p className="note">
                EntityRegistry{' '}
                {network.contracts?.entityRegistry ? (
                  <CopyId value={network.contracts.entityRegistry} label="EntityRegistry" />
                ) : (
                  'not set'
                )}
              </p>
              {network.rpcs?.[0] ? <NetworkRpc name={name} published={network.rpcs[0]} /> : null}
            </details>
            );
          })}
          <details>
            <summary>Add a network</summary>
            <p className="note">
              Connect a network that already has the xln contracts. Check the network and the addresses first.
            </p>
            <form
              onSubmit={event => {
                event.preventDefault();
                void submit();
              }}
            >
              {(Object.keys(LABELS) as Array<keyof typeof LABELS>).map(key => (
                <label className="field" key={key}>
                  {LABELS[key]}
                  <input
                    className="input"
                    data-testid={`network-${key}`}
                    required
                    value={draft[key]}
                    disabled={busy}
                    onChange={event => setDraft(value => ({ ...value, [key]: event.target.value }))}
                  />
                </label>
              ))}
              {CONTRACT_FIELDS.map(key => (
                <label className="field" key={key}>
                  {key}
                  <input
                    className="input mono"
                    data-testid={`network-contract-${key}`}
                    required
                    value={draft.contracts[key]}
                    disabled={busy}
                    onChange={event =>
                      setDraft(value => ({ ...value, contracts: { ...value.contracts, [key]: event.target.value } }))
                    }
                  />
                </label>
              ))}
              <button className="btn primary" data-testid="network-connect" disabled={busy}>
                {busy ? 'Checking the network…' : 'Check and connect'}
              </button>
            </form>
          </details>
        </>
      )}
      {notice && (
        <div className="note" data-testid="network-notice" role={notice.error ? 'alert' : 'status'}>
          {notice.error ? <ErrorText message={notice.text} /> : notice.text}
        </div>
      )}
    </details>
  );
}
