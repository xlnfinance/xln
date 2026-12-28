import type { JReplica } from '@xln/core/types/jurisdiction-runtime';
import { readNetworkLink, shareNetworkLink, walletShareBase } from '../runtime/network-input';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { getEmbeddedEnv } from '../runtime/adapter';
import { CONTRACT_FIELDS, connectNetwork, replaceNetworkRpc, type NetworkDraft } from '../runtime/network';
import { useApp } from '../runtime/store';
import { NetworkRpcControls } from './NetworkRpcControls';
import { CopyId } from './CopyId';
import { ErrorText } from './ErrorText';
import { JurisdictionSyncBar, resolveJurisdictionSync } from './JurisdictionSyncBar';
import '../styles/jurisdictions.css';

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
const IDENTITY_FIELDS: ReadonlyArray<keyof typeof LABELS> = ['name', 'chainId', 'ticker', 'blockTimeMs'];

const contractLabel = (field: string): string => field.charAt(0).toUpperCase() + field.slice(1);

/** One subject of a network: its name, an optional line about it and its controls. */
export function NetworkSection({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="network-section" role="group" aria-label={title}>
      <div className="network-section-head">
        <h3 className="network-section-title">{title}</h3>
        {note && <p className="note">{note}</p>}
      </div>
      <div className="network-section-body">{children}</div>
    </div>
  );
}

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
      chainId={network?.chainId}
      active={active}
      watcherReceiptCommitment={network?.watcherReceiptCommitment}
      onReplace={async rpc => {
        await replaceNetworkRpc(name, rpc);
        onReplaced?.();
      }}
    />
  );
}

export function AddNetwork({ initial, onClose }: { initial?: NetworkDraft; onClose?: () => void }) {
  const [draft, setDraft] = useState(initial ?? INITIAL);
  const [includeRpc, setIncludeRpc] = useState(false);
  const [link, setLink] = useState('');
  const [proposal, setProposal] = useState('');
  const clearShare = () => {
    setIncludeRpc(false);
    setLink('');
    setProposal('');
    setNotice(null);
  };
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const share = async (catalog: boolean): Promise<void> => {
    setNotice(null);
    setLink('');
    setProposal('');
    try {
      const url = shareNetworkLink(draft, walletShareBase(), !catalog && includeRpc);
      if (catalog) {
        const details = readNetworkLink(new URL(url).hash);
        if (!details) throw new Error('Check network details');
        const { name, chainId, ticker, blockTimeMs, deploymentBlock, contracts } = details;
        const request = {
          name, chainId: Number(chainId), currency: ticker, blockTimeMs: Number(blockTimeMs),
          entityRegistryDeploymentBlock: Number(deploymentBlock), contracts,
        };
        const issue = new URL('https://github.com/xlnfinance/xln/issues/new');
        issue.searchParams.set('title', 'Jurisdiction proposal · ' + name);
        issue.searchParams.set('body', [
          'Please review this deployment for the XLN catalog.', '',
          JSON.stringify(request, null, 2), '', 'Public RPC (no private keys or access tokens): ', 'Explorer: ',
        ].join('\n'));
        setProposal(issue.href);
        return;
      }
      setLink(url);
      try {
        await navigator.clipboard.writeText(url);
        setNotice({ error: false, text: 'Review link copied. Only the recipient can connect the network.' });
      } catch {
        setNotice({ error: false, text: 'Select and copy the review link below.' });
      }
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
    }
  };
  // A pending RPC check belongs to this form and its original runtime only.
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const submit = async (): Promise<void> => {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setNotice(null);
    try {
      await connectNetwork(draft, request.signal);
      setNotice({
        error: false,
        text: `${draft.name.trim()} connected. Create or select an entity on this network to use it.`,
      });
      setDraft(INITIAL);
      setLink('');
      setProposal('');
      setIncludeRpc(false);
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : String(error) });
    } finally {
      pending.current = null;
      setBusy(false);
    }
  };
  const settingField = (key: keyof typeof LABELS) => (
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
  );

  return (
    <>
      <details className="network-add" open={initial ? true : undefined} data-testid="add-jurisdiction">
        <summary>{initial ? 'Review network details' : 'Add a network'}</summary>
        <div className="network-intro">
          {initial && (
            <div className="network-review">
              <p>Check the RPC and contract addresses independently before connecting.</p>
              <button type="button" className="btn sm" disabled={busy} onClick={onClose}>Dismiss</button>
            </div>
          )}
          <p className="note">
            Connect an EVM network with existing XLN contracts. Check the network and addresses first.
          </p>
        </div>
        <form
          className="network-form"
          onChange={clearShare}
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <NetworkSection title="Network">
            <div className="network-fields paired">{IDENTITY_FIELDS.map(settingField)}</div>
          </NetworkSection>
          <NetworkSection title="Connection" note="The wallet reads this network through the RPC address.">
            <div className="network-fields">{settingField('rpc')}</div>
          </NetworkSection>
          <NetworkSection title="Contracts" note="Compare every address with a source you trust.">
            <div className="network-fields">
              {CONTRACT_FIELDS.map(key => (
                <label className="field" key={key}>
                  {contractLabel(key)}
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
              {settingField('deploymentBlock')}
            </div>
          </NetworkSection>
          <div className="network-submit">
            <button className="btn primary" data-testid="network-connect" disabled={busy}>
              {busy ? 'Checking the network…' : 'Check and connect'}
            </button>
          </div>
        </form>
        <div className="network-share">
          <NetworkSection title="Share" note="Send these details to one person, or propose them for the catalog.">
            <label className="network-check">
              <input type="checkbox" checked={includeRpc} disabled={busy} onChange={event => {
                clearShare();
                setIncludeRpc(event.target.checked);
              }} />
              <span>Include this public HTTPS RPC in the personal link</span>
            </label>
            <p className="note">Never share a private endpoint or one that contains an access key.</p>
            <div className="network-actions">
              <button type="button" className="btn" disabled={busy} data-testid="network-copy-link"
                onClick={() => void share(false)}>Copy invitation link</button>
              <button type="button" className="btn" disabled={busy} data-testid="network-propose"
                onClick={() => void share(true)}>Propose for catalog</button>
            </div>
            {link && <input aria-label="Invitation link" data-testid="network-share-url" className="input"
              readOnly value={link} onFocus={event => event.target.select()} />}
            {proposal && (
              <div className="network-proposal">
                <p className="note">
                  The proposal contains the network settings and contract addresses above. RPC addresses are excluded.
                  Add a public RPC on GitHub and submit it for review. Approval is separate.
                </p>
                <a href={proposal} target="_blank" rel="noopener noreferrer">Open draft on GitHub</a>
              </div>
            )}
          </NetworkSection>
        </div>
      </details>
      {notice && (
        <div className="note network-notice" data-testid="network-notice" role={notice.error ? 'alert' : 'status'}>
          {notice.error ? <ErrorText message={notice.text} /> : notice.text}
        </div>
      )}
    </>
  );
}

export function NetworkDetails({ name, network }: { name: string; network: JReplica }) {
  const deployed = network.entityRegistryDeploymentBlock;
  const hasContracts = deployed !== undefined || CONTRACT_FIELDS.some(field => network.contracts?.[field]);
  const published = network.rpcs?.[0];
  const others = network.rpcs?.slice(1) ?? [];
  return (
    <>
      {hasContracts && (
        <NetworkSection title="Contracts">
          <div className="network-facts">
            {CONTRACT_FIELDS.map(field => {
              const address = network.contracts?.[field];
              return address && (
                <div className="kv" key={field}>
                  <span className="k">{contractLabel(field)}</span>
                  <span className="v"><CopyId value={address} label={field} head={6} tail={4} /></span>
                </div>
              );
            })}
            {deployed !== undefined && (
              <div className="kv">
                <span className="k">EntityRegistry deployment</span>
                <span className="v">#{deployed.toLocaleString()}</span>
              </div>
            )}
          </div>
        </NetworkSection>
      )}
      {(published || others.length > 0) && (
        <NetworkSection title="Connection">
          {others.map((rpc, index) => (
            <p className="note mono" key={index}>RPC {index + 2} · {rpc}</p>
          ))}
          {published && <NetworkRpc name={name} published={published} />}
        </NetworkSection>
      )}
    </>
  );
}

export function useNetworkProgress(name: string) {
  const env = getEmbeddedEnv();
  const views = useApp(state => state.chainSync);
  const replica = env?.state.jReplicas.get(name);
  const heights = [...(env?.state.eReplicas.values() ?? [])]
    .filter(row => row.state.config.jurisdiction?.name === name)
    .map(row => Number(row.state.lastFinalizedJHeight ?? 0));
  const root = heights.length ? Math.min(...heights) : undefined;
  const saved = Number(replica?.blockNumber ?? 0n);
  return { saved, progress: resolveJurisdictionSync(name, saved, root, views) };
}

function NetworkSettings({ name, network, open }: { name: string; network: JReplica; open: boolean }) {
  const { progress } = useNetworkProgress(name);
  return (
    <details data-chain-id={network.chainId} open={open || undefined} data-testid={`network-row-${name}`}>
      <summary>{name} · chain {network.chainId}</summary>
      <JurisdictionSyncBar name={name} {...progress} testId={`network-sync-${name}`} />
      <NetworkDetails name={name} network={network} />
    </details>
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
  const env = getEmbeddedEnv();
  return (
    <details id="networks" ref={panel} data-testid="settings-networks">
      <summary>Networks</summary>
      {!env ? (
        <p className="note">You change networks on the machine where this wallet runs.</p>
      ) : (
        <>
          {[...env.state.jReplicas.entries()].map(([name, network]) => (
            <NetworkSettings key={name} name={name} network={network} open={reviewRpcs} />
          ))}
          <AddNetwork />
        </>
      )}
    </details>
  );
}
