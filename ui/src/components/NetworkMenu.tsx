import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import { chainSyncText } from '../runtime/chain-catchup';
import { useApp } from '../runtime/store';
import type { WalletView } from '../runtime/views';
import { getEmbeddedEnv } from '../runtime/adapter';
import { getExtension } from '../runtime/extension';
import { useServedEntities } from '../runtime/entities';
import { isNumbered } from '../runtime/financial/ownership';
import { openNetwork } from '../runtime/hosted';
import { networkChoices, type NetworkChoice } from '../runtime/network-choice';
import { useSwitchEntity } from '../runtime/open-forms';
import { Loading } from './Loading';
import { JurisdictionSyncBar, resolveJurisdictionSync } from './JurisdictionSyncBar';
import { NetworkMark } from './Marks';
import { Picker } from './Picker';

/** Other extensions read the pages of a site. They cannot read the desktop app or the pages of our extension. */
const isWebPage = (): boolean => !('xlnDesktop' in window) && !getExtension();

/** What a person must know before a key enters this page. The desktop app has no browser around it. */
export function BrowserSafety({ demo }: { demo: boolean }) {
  if ('xlnDesktop' in window || (!demo && !isWebPage())) return null;
  return (
    <p className="note" data-testid="web-security-banner">
      {demo ? (
        <><b>Test funds only.</b> Never import a real wallet here.</>
      ) : (
        <><b>Web preview.</b> Browser extensions can access wallet data. <a href="/install#wallet-guide">Compare wallet setups</a></>
      )}
    </p>
  );
}

/** Under the name of the wallet on every screen, so nobody takes test money for real money. */
export const moneyKind = (chainId?: number): string | null =>
  chainId === undefined ? null : isDemoNetwork([chainId]) ? 'Test money' : isWebPage() ? 'Web preview' : null;

/** The one place for the network: it chooses whose balances, Accounts and activity the wallet shows, and names the contracts. */
export function NetworkMenu({ wallet }: { wallet: WalletView }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const switchTo = useSwitchEntity();
  // A new network takes seconds to open, and its owner may walk on meanwhile: the last page counts, not the first.
  const switchNow = useRef(switchTo);
  useEffect(() => { switchNow.current = switchTo; });
  const [opening, setOpening] = useState('');
  const entities = useServedEntities(open);
  const troubled = useApp(s => s.chainSync).length > 0;
  const syncViews = useApp(s => s.chainSync);
  const network = wallet.frame?.activeEntity?.core?.config.jurisdiction;
  const current = network?.name ?? wallet.jurisdiction;
  const networks = useApp(s => s.networks);
  const env = getEmbeddedEnv();
  const rows = open ? networkChoices({
    connected: env?.state.jReplicas.keys() ?? [],
    published: env ? networks.values() : [],
    entities,
    activeEntityId: wallet.entityId,
    isCompany: isNumbered,
  }) : [];
  const refusal = ({ name, state }: NetworkChoice): string | undefined => {
    if (state === 'closed') return 'Not open yet';
    if (state === 'wallet' || networks.get(name)?.open) return undefined;
    return isTronChainId(Number(env?.state.jReplicas.get(name)?.chainId)) ? 'You have no wallet here' : undefined;
  };
  const choose = (name: string): void => {
    const row = rows.find(entry => entry.name === name);
    if (row?.entityId) switchTo(row.entityId);
    // The owner connected this one by hand, so only a registered Entity can stand there.
    else if (!networks.get(name)?.open) navigate('/ownership', { state: { network: name } });
    else {
      setOpening(name);
      void openNetwork(name)
        .then(entityId => switchNow.current(entityId))
        .catch((error: unknown) => useApp.getState().toast(error instanceof Error ? error.message : String(error), 'danger'))
        .finally(() => setOpening(''));
    }
  };
  return (
    <div className="network">
      <Picker
        label="Jurisdiction"
        className="network-button"
        testId="jurisdiction-banner"
        optionTestId="network-option"
        choices={rows.map(row => ({
          id: row.name,
          mark: <NetworkMark name={row.name} size={32} />,
          name: row.name,
          note: row.label ?? 'No wallet here yet. Press to open.',
          refused: refusal(row),
        }))}
        value={current || null}
        disabled={opening !== ''}
        onChange={choose}
        onOpenChange={setOpen}
        placeholder={current || 'Loading the Jurisdiction…'}
        empty="Loading your Jurisdictions…"
        face={(
          <>
            {current ? <NetworkMark name={current} size={22} /> : null}
            <span>{opening ? `Opening ${opening}…` : current || <Loading size="line" label="Loading the Jurisdiction…" />}</span>
            {troubled ? <i className="late" /> : null}
          </>
        )}
        foot={() => (
          <>
            <BrowserSafety demo={isDemoNetwork([network?.chainId])} />
            {env && env.state.jReplicas.size > 0 ? (
              <div className="stack" style={{ gap: 6, marginTop: 8, marginBottom: 8 }} data-testid="jurisdiction-sync-list">
                {[...env.state.jReplicas.entries()].map(([jName, jRep]) => {
                  const head = Number(jRep.blockNumber ?? 0n);
                  const replicaRoot = [...env.state.eReplicas.values()]
                    .filter(r => r.state.config.jurisdiction?.name === jName)
                    .map(r => Number(r.state.lastFinalizedJHeight ?? 0));
                  const finalizedRoot = replicaRoot.length > 0 ? Math.min(...replicaRoot) : undefined;
                  const resolved = resolveJurisdictionSync(jName, head, finalizedRoot, syncViews);
                  return (
                    <JurisdictionSyncBar
                      key={jName}
                      name={jName}
                      {...resolved}
                    />
                  );
                })}
              </div>
            ) : null}
            <details data-testid="jurisdiction-stack">
              <summary>Jurisdiction details</summary>
              <p className="note">This Jurisdiction enforces the rules. Every Jurisdiction has its own xln contracts and its own people in charge of them.</p>
              <dl>
                <dt>Chain</dt><dd data-testid="jurisdiction-chain">{network?.chainId ?? 'Not loaded'}</dd>
                <dt>Depository</dt><dd>{network?.depositoryAddress || 'Not loaded'}</dd>
                <dt>Entity Provider</dt><dd>{network?.entityRegistryAddress || 'Not loaded'}</dd>
              </dl>
            </details>
          </>
        )}
      />
    </div>
  );
}

/** A network that is late or silent makes balances old, so this stands on the page itself and not in the menu. */
export function ChainSyncNotices() {
  return useApp(s => s.chainSync).map((view, index) => (
    view.state === 'syncing' || view.state === 'stalled' ? (
      <div key={index} className="notice" role="status" data-testid="chain-sync" data-state={view.state}>
        <JurisdictionSyncBar
          name={view.jurisdiction}
          through={view.through}
          target={view.target}
          startBlock={view.startBlock}
          finalizedRoot={view.finalizedRoot}
          state={view.state}
          detail={chainSyncText(view)}
        />
      </div>
    ) : (
      <p key={index} className="notice" role="status" data-testid="chain-sync" data-state={view.state}>{chainSyncText(view)}</p>
    )
  ));
}
