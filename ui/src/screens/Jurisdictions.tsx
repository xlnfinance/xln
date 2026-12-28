import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { formatUnits } from 'ethers';
import type { JReplica } from '@xln/core/types/jurisdiction-runtime';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { getDesktopBridge, type FullNodeStatus } from '../runtime/desktop';
import { useI18n } from '../i18n/useI18n';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useServedEntities } from '../runtime/entities';
import type { NetworkInfo } from '../runtime/network-catalog';
import { readNetworkLink, type NetworkDraft } from '../runtime/network-input';
import { useApp } from '../runtime/store';
import { PageHead, MORE } from '../components/PageHead';
import { ErrorText } from '../components/ErrorText';
import { AddNetwork, NetworkDetails, NetworkSection, useNetworkProgress } from '../components/Networks';
import { JurisdictionSyncBar } from '../components/JurisdictionSyncBar';

type LocalNetwork = { name: string; network: JReplica };

/**
 * A known mark is drawn only for a network of the site catalog. A network that a person
 * added by hand or from a link gets its initial, so a borrowed name never borrows a logo.
 */
function markOf(listed: NetworkInfo | undefined): 'ethereum' | 'tron' | 'initial' {
  if (!listed) return 'initial';
  const name = listed.name.toLowerCase();
  if (listed.currency === 'TRX' || name.startsWith('tron')) return 'tron';
  return name.startsWith('ethereum') || name.startsWith('sepolia') ? 'ethereum' : 'initial';
}

function NetworkGlyph({ name, listed }: { name: string; listed: NetworkInfo | undefined }) {
  const mark = markOf(listed);
  return (
    <span className="jurisdiction-glyph" data-mark={mark} aria-hidden="true">
      {mark === 'ethereum' && (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 3 6.4 12.15 12 9.65z" />
          <path d="M12 3v6.65l5.6 2.5z" opacity=".7" />
          <path d="M6.4 12.15 12 15.4V9.65z" opacity=".7" />
          <path d="M12 15.4l5.6-3.25L12 9.65z" opacity=".45" />
          <path d="M12 21v-4.5l-5.6-3.3z" />
          <path d="M12 16.5V21l5.6-7.8z" opacity=".7" />
        </svg>
      )}
      {mark === 'tron' && (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
          <path d="M4.5 4.5 16 6.6l4 3.7-9.2 10.2z" />
          <path d="m4.5 4.5 7.6 7.3L16 6.6M12.1 11.8l7.9-1.5M12.1 11.8l-1.3 8.7" />
        </svg>
      )}
      {mark === 'initial' && name.charAt(0).toUpperCase()}
    </span>
  );
}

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
  const entry = useApp(state => state.networks.get(name));
  const listed = entry?.chainId === network.chainId ? entry : undefined;
  const currency = listed?.currency;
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
  const isTron = adapter?.mode === 'tron' || network.watcherReceiptCommitment === 'tron-rpc-attested';
  const watching = adapter?.isWatching() ?? false;
  const active = getEmbeddedEnv()?.infrastructure?.trustedJurisdictionRpcUrls
    ?.get(getJurisdictionIdentityRef(network).toLowerCase()) ?? rpc;
  return (
    <section className="jurisdiction-row" data-testid="jurisdiction-row" aria-label={name}>
      <div className="jurisdiction-top">
        <NetworkGlyph name={name} listed={listed} />
        <div className="jurisdiction-id">
          {progress.state === 'synced' ? (
            <div className="jurisdiction-heading">
              <strong>{name}</strong>
              <span className="jurisdiction-status" data-live={watching && scan > 0}>
                {!watching ? 'Not watching' : scan > 0 ? 'Watching' : 'Checking'}
              </span>
            </div>
          ) : <JurisdictionSyncBar name={name} {...progress} />}
          <div className="jurisdiction-meta">
            <span>Chain {network.chainId}{currency ? ' · ' + currency : ''}</span>
            <span>RPC · {active || 'Unavailable'}</span>
          </div>
        </div>
      </div>
      <dl className="jurisdiction-values">
        <div><dt>Saved block · Entity</dt><dd>{progress.finalizedRoot === undefined ? '—' : '#' + progress.finalizedRoot.toLocaleString('en-US')}</dd></div>
        <div><dt>Scanned</dt><dd>{scan > 0 ? '#' + scan.toLocaleString('en-US') : '—'}</dd></div>
        <div>
          <dt>Last scan advance</dt>
          <dd>{lastAdvance
            ? <time dateTime={lastAdvance.toISOString()} title={lastAdvance.toLocaleString()}>
                {today ? lastAdvance.toLocaleTimeString() : lastAdvance.toLocaleString()}
              </time>
            : '—'}</dd>
        </div>
        <div><dt>{isTron ? 'TRON resources' : 'Gas price (EVM)'}</dt><dd>{price}</dd></div>
      </dl>
      <details className="jurisdiction-disclosure">
        <summary>Contracts and RPC</summary>
        <div className="jurisdiction-panel">
          <NetworkSection title="Network">
            <div className="network-facts">
              <div className="kv">
                <span className="k">Saved watcher block</span>
                <span className="v">#{saved.toLocaleString('en-US')}</span>
              </div>
              {network.blockTimeMs ? (
                <div className="kv">
                  <span className="k">Block time</span>
                  <span className="v">{network.blockTimeMs / 1000} s</span>
                </div>
              ) : null}
              {network.watcherConfirmationDepth !== undefined && (
                <div className="kv">
                  <span className="k">Confirmation depth</span>
                  <span className="v">{network.watcherConfirmationDepth}</span>
                </div>
              )}
              <div className="kv">
                <span className="k">Tokens</span>
                <span className="v">{network.tokenRegistry?.length ?? 0}</span>
              </div>
            </div>
          </NetworkSection>
          <NetworkDetails name={name} network={network} />
          {!isTron && (
            <NetworkSection title="Share" note="Opens the network form with these details. The RPC address is left out.">
              <button type="button" className="btn sm" onClick={share}>Invite or propose this network</button>
            </NetworkSection>
          )}
        </div>
      </details>
    </section>
  );
}

function RemoteJurisdictions() {
  const entities = useServedEntities();
  const names = [...new Set(entities.flatMap(row => row.jurisdiction ? [row.jurisdiction] : []))];
  return (
    <>
      <p className="note">This wallet runs on another machine. Open it there for live data and network changes.</p>
      {names.length > 0 && (
        <div className="jurisdiction-names">
          {names.map(name => (
            <div className="jurisdiction-name" key={name}>
              <NetworkGlyph name={name} listed={undefined} />
              <strong>{name}</strong>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function LocalJurisdictions() {
  const env = getEmbeddedEnv();
  const catalog = useApp(state => state.networks);
  const [, redraw] = useState(0);
  const [draft, setDraft] = useState<NetworkDraft>();
  const [revision, nextRevision] = useState(0);
  const review = (input: NetworkDraft | undefined) => {
    setProblem('');
    setDraft(input);
    nextRevision(n => n + 1);
  };
  const [problem, setProblem] = useState('');
  const form = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { hash } = useLocation();
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) redraw(n => n + 1); }, 3000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    try {
      review(readNetworkLink(hash) ?? undefined);
    } catch (error) {
      review(undefined);
      setProblem(error instanceof Error ? error.message : 'Invalid network link');
    }
  }, [hash]);
  useEffect(() => {
    if (draft) form.current?.querySelector('summary')?.focus();
  }, [draft, revision]);
  if (!env) return null;
  const count = env.state.jReplicas.size;
  const offered = [...catalog.values()].filter(row => !env.state.jReplicas.has(row.name));
  return (
    <>
      {problem && <p className="jurisdiction-problem" role="alert"><ErrorText message={problem} /></p>}
      <div className="jurisdiction-form" ref={form}>
        <p className="jurisdiction-count">
          {count === 0 ? 'No networks yet' : count === 1 ? '1 network' : count + ' networks'}
        </p>
        <AddNetwork key={revision} {...(draft ? { initial: draft } : {})}
          onClose={() => { review(undefined); navigate('/jurisdictions', { replace: true }); }} />
      </div>
      <div className="jurisdiction-list">
        {[...env.state.jReplicas].map(([name, network]) => (
          <JurisdictionRow key={name} name={name} network={network} onShare={review} />
        ))}
        {offered.length > 0 && (
          <details className="jurisdiction-disclosure jurisdiction-catalog">
            <summary>Other networks in the catalog ({offered.length})</summary>
            <div className="jurisdiction-names">
              {offered.map(row => (
                <div key={row.name} className="jurisdiction-name">
                  <NetworkGlyph name={row.name} listed={row} />
                  <div>
                    <strong>{row.name}</strong>
                    <span>Chain {row.chainId} · {row.currency}</span>
                  </div>
                  <span className="jurisdiction-offer">{row.open ? 'Available from the network menu' : 'Announced'}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </>
  );
}

const nodeMessages = {
  checking: 'Checking the local XLNC node…',
  unknown: 'Local XLNC status is unavailable.',
  unconfigured: 'Set up an XLNC observer on this computer to start it with the wallet.',
  'invalid-directory': 'Check the absolute path in XLNC_HOME and the network profile inside it.',
  'missing-runtime': 'This installation is missing the XLNC launcher. Reinstall the full desktop app.',
  starting: 'Starting the local XLNC observer…',
  running: 'The local XLNC observer is running. Check sync progress in the network details.',
  stopped: 'The local XLNC observer stopped. Quit and reopen the app to restart it.',
  failed: 'The local XLNC observer failed. Check the profile, Java and Besu, then quit and reopen the app.',
} satisfies Record<FullNodeStatus | 'checking' | 'unknown', string>;

function FullNode() {
  const desktop = getDesktopBridge();
  const [status, setStatus] = useState<keyof typeof nodeMessages>('checking');
  useEffect(() => {
    if (!desktop) return;
    const read = desktop.getFullNodeStatus;
    if (!read) { setStatus('unknown'); return; }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const state = await read().catch(() => 'unknown' as const);
      if (!active) return;
      setStatus(state);
      if (state === 'starting' || state === 'running' || state === 'unknown') timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [desktop]);
  return (
    <NetworkSection title="Become a full node">
      <p role="status" className="note">
        {desktop ? nodeMessages[status] : 'Browsers and extensions use RPC. Run a full node on your computer to verify XLNC blocks locally.'}
      </p>
      <details className="jurisdiction-disclosure">
        <summary>Set up a local XLNC node</summary>
        <div className="network-section-body">
          {!desktop && (
            <a className="btn" href="https://xln.finance/install" target="_blank" rel="noopener noreferrer">Get the desktop app</a>
          )}
          <p className="note">
            Install Java 21 and the XLNC build of Besu. Set <code>JAVA_HOME</code> and <code>XLNC_BESU_BIN</code> for the app.
            Use a trusted observer profile without validator keys. Syncing uses disk space, memory and bandwidth.
          </p>
          <p className="note">
            Put the profile in <code>~/.xln/xlnc</code> or set <code>XLNC_HOME</code> to its absolute directory.
            The desktop app starts the node when it opens. Quit the app to stop it.
          </p>
          <p className="note">
            For a manual start, install Bun and run this from the XLN source directory with the app closed.
            Replace <code>&lt;dir&gt;</code> with your profile directory.
          </p>
          <code>bun run xlnc:node &lt;dir&gt;</code>
          <div className="network-proposal">
            <a href="https://github.com/xlnfinance/xln/blob/main/docs/xlnc.md" target="_blank" rel="noopener noreferrer">XLNC setup guide</a>
          </div>
        </div>
      </details>
    </NetworkSection>
  );
}

export function Jurisdictions() {
  const { t } = useI18n();
  const vault = useApp(state => state.activeVaultId);
  return (
    <div className="screen jurisdictions" data-testid="jurisdictions-page">
      <PageHead title={t('nav.jurisdictions')} parent={MORE} />
      {getEmbeddedEnv() ? <LocalJurisdictions key={vault} /> : <RemoteJurisdictions />}
      <FullNode />
    </div>
  );
}
