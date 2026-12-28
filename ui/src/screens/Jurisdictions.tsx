import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { formatUnits } from 'ethers';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { useI18n } from '../i18n/useI18n';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useServedEntities } from '../runtime/entities';
import { readNetworkLink, type NetworkDraft } from '../runtime/network-input';
import { useApp } from '../runtime/store';
import { PageHead, MORE } from '../components/PageHead';
import { ErrorText } from '../components/ErrorText';
import { AddNetwork, NetworkDetails, useNetworkProgress } from '../components/Networks';
import { JurisdictionSyncBar } from '../components/JurisdictionSyncBar';

type LocalNetwork = { name: string; network: JReplica };

function useGasPrice(name: string, network: JReplica) {
  const env = getEmbeddedEnv();
  const live = env?.infrastructure?.liveJAdapters?.get(name);
  const adapter = live && live.chainId === network.chainId ? live : undefined;
  const [quote, setQuote] = useState<{ source: typeof adapter; text: string; at: number }>();
  useEffect(() => {
    if (!adapter || adapter.mode === 'browservm') return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (document.visibilityState !== 'hidden') {
        let text = 'Unavailable';
        try {
          if (adapter.mode === 'tron') {
            const rates = await adapter.getTronPrices?.();
            if (rates) text = rates.energy + ' SUN/Energy · ' + rates.bandwidth + ' SUN/byte';
          } else {
            const { gasPrice } = await adapter.provider.getFeeData();
            if (gasPrice !== null) text = formatUnits(gasPrice, 9) + ' gwei';
          }
        } catch {
          // A failed quote must not leave the previous price on the screen.
        }
        if (!active || env !== getEmbeddedEnv() || env?.infrastructure?.liveJAdapters?.get(name) !== adapter) return;
        setQuote({ source: adapter, text, at: Date.now() });
      }
      if (active) timer = setTimeout(refresh, 15_000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [name, env, adapter]);
  const price = !adapter || adapter.mode === 'browservm' ? 'Unavailable'
    : quote?.source !== adapter ? 'Checking…' : Date.now() - quote.at > 30_000 ? 'Out of date' : quote.text;
  return { adapter, price };
}

function JurisdictionRow({ name, network, onShare }: LocalNetwork & { onShare: (draft: NetworkDraft) => void }) {
  const currency = useApp(state => state.networks.get(name)?.currency);
  const { adapter, price } = useGasPrice(name, network);
  const { saved, progress } = useNetworkProgress(name);
  const scan = adapter?.getWatcherScanProgress?.().scannedThroughHeight ?? 0;
  const movedAt = scan > 0 ? adapter?.getHeadMovedAtMs?.() : null;
  const lastAdvance = movedAt ? new Date(movedAt) : null;
  const today = lastAdvance && lastAdvance.toDateString() === new Date().toDateString();
  const rpc = network.rpcs?.[0] ?? '';
  const share = () => onShare({
    name: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''),
    chainId: String(network.chainId ?? ''), ticker: currency ?? '',
    rpc: '', blockTimeMs: String(network.blockTimeMs ?? ''),
    deploymentBlock: String(network.entityRegistryDeploymentBlock ?? ''),
    contracts: {
      depository: network.contracts?.depository ?? '', entityRegistry: network.contracts?.entityRegistry ?? '',
      account: network.contracts?.account ?? '', clauseEvaluator: network.contracts?.clauseEvaluator ?? '',
    },
  });
  const watching = adapter?.isWatching() ?? false;
  const active = getEmbeddedEnv()?.infrastructure?.trustedJurisdictionRpcUrls
    ?.get(getJurisdictionIdentityRef(network).toLowerCase()) ?? rpc;
  return (
    <section className="jurisdiction-row" data-testid="jurisdiction-row" aria-label={name}>
      {progress.state === 'synced' ? (
        <div className="jurisdiction-heading">
          <strong>{name}</strong>
          <span className="muted">{!watching ? 'Not watching' : scan > 0 ? 'Watching' : 'Checking'}</span>
        </div>
      ) : <JurisdictionSyncBar name={name} {...progress} />}
      <div className="jurisdiction-meta">
        <span>Chain {network.chainId}{currency ? ' · ' + currency : ''}</span>
        <span>RPC · {active || 'Unavailable'}</span>
      </div>
      <dl className="jurisdiction-values">
        <div><dt>Saved block</dt><dd>#{saved.toLocaleString('en-US')}</dd></div>
        <div><dt>Scanned</dt><dd>{scan > 0 ? '#' + scan.toLocaleString('en-US') : '—'}</dd></div>
        <div>
          <dt>Last scan advance</dt>
          <dd>{lastAdvance
            ? <time dateTime={lastAdvance.toISOString()} title={lastAdvance.toLocaleString()}>
                {today ? lastAdvance.toLocaleTimeString() : lastAdvance.toLocaleString()}
              </time>
            : '—'}</dd>
        </div>
        <div><dt>{adapter?.mode === 'tron' ? 'TRON resources' : 'Gas price (EVM)'}</dt><dd>{price}</dd></div>
      </dl>
      <details>
        <summary>Contracts and RPC</summary>
        <p className="note">Confirmed by local entities {progress.finalizedRoot === undefined ? '—' : '#' + progress.finalizedRoot.toLocaleString('en-US')}
          {network.blockTimeMs ? ' · ' + network.blockTimeMs / 1000 + ' s per block' : ''}
          {network.watcherConfirmationDepth !== undefined ? ' · confirmation depth ' + network.watcherConfirmationDepth : ''}
          {' · ' + (network.tokenRegistry?.length ?? 0) + ' tokens'}</p>
        <NetworkDetails name={name} network={network} />
        {adapter?.mode !== 'tron' && network.watcherReceiptCommitment !== 'tron-rpc-attested' &&
          <button type="button" className="btn sm" onClick={share}>Invite or propose this network</button>}
      </details>
    </section>
  );
}

function RemoteJurisdictions() {
  const entities = useServedEntities();
  const names = [...new Set(entities.map(row => row.jurisdiction).filter(Boolean))];
  return (
    <>
      <p className="note">This wallet runs on another machine. Open it there for live data and network changes.</p>
      {names.map(name => <div className="kv" key={name}>{name}</div>)}
    </>
  );
}

function LocalJurisdictions() {
  const env = getEmbeddedEnv();
  const catalog = useApp(state => state.networks);
  const [, redraw] = useState(0);
  const [draft, setDraft] = useState<NetworkDraft>();
  const [problem, setProblem] = useState('');
  const form = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { hash } = useLocation();
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) redraw(n => n + 1); }, 3000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    setProblem('');
    try {
      setDraft(readNetworkLink(hash) ?? undefined);
    } catch (error) {
      setDraft(undefined);
      setProblem(error instanceof Error ? error.message : 'Invalid network link');
    }
  }, [hash]);
  useEffect(() => {
    if (draft) form.current?.querySelector('summary')?.focus();
  }, [draft]);
  if (!env) return null;
  const offered = [...catalog.values()].filter(row => !env.state.jReplicas.has(row.name));
  return (
    <>
      {problem && <p role="alert"><ErrorText message={problem} /></p>}
      <div className="jurisdiction-form" ref={form}>
        <AddNetwork key={draft ? JSON.stringify(draft) : 'new'} {...(draft ? { initial: draft } : {})}
          onClose={() => { setDraft(undefined); navigate('/jurisdictions', { replace: true }); }} />
      </div>
      {[...env.state.jReplicas].map(([name, network]) => (
        <JurisdictionRow key={name} name={name} network={network} onShare={setDraft} />
      ))}
      {offered.length > 0 && (
        <details>
          <summary>Other networks in the catalog ({offered.length})</summary>
          {offered.map(row => (
            <div key={row.name} className="kv">
              <span>{row.name} · {row.chainId}</span>
              <span className="v">{row.open ? 'Available from the network menu' : 'Announced'}</span>
            </div>
          ))}
        </details>
      )}
    </>
  );
}

export function Jurisdictions() {
  const { t } = useI18n();
  const vault = useApp(state => state.activeVaultId);
  return (
    <div className="screen jurisdictions" data-testid="jurisdictions-page">
      <PageHead title={t('nav.jurisdictions')} parent={MORE} />
      {getEmbeddedEnv() ? <LocalJurisdictions key={vault} /> : <RemoteJurisdictions />}
    </div>
  );
}
