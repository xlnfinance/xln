import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isTronChainId } from '@xln/core/jurisdiction/adapter/chain-ids';
import { isDemoNetwork } from '@xln/frontend/lib/config/demo-accounts';
import { getJurisdictionBadgeInfo } from '@xln/frontend/lib/utils/identity/jurisdictionBadge';
import { chainSyncText } from '../runtime/chain-catchup';
import { useApp } from '../runtime/store';
import type { WalletView } from '../runtime/views';
import { setTourActive, useTour } from '../tour/progress';
import { getEmbeddedEnv } from '../runtime/adapter';
import { useServedEntities } from '../runtime/entities';
import { isNumbered } from '../runtime/financial/ownership';
import { publishedNetworks } from '../runtime/hosted';
import { networkChoices, type NetworkChoice } from '../runtime/network-choice';
import { useSwitchEntity } from '../runtime/open-forms';
import { Loading } from './Loading';
import { NetworkMark } from './Marks';
import { Picker } from './Picker';

/** What a person must know before a key enters this page. The desktop app has no browser around it. */
export function BrowserSafety({ demo }: { demo: boolean }) {
  if ('xlnDesktop' in window) return null;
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

const NOTES = { wallet: undefined, none: 'You have no wallet here yet. Press to open one.', closed: undefined };
const shownName = (name: string): string => getJurisdictionBadgeInfo(name)?.name ?? name;

/** The one place for the network: it chooses whose balances, Accounts and activity the wallet shows, and names the contracts. */
export function NetworkMenu({ wallet }: { wallet: WalletView }) {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const switchTo = useSwitchEntity();
  const entities = useServedEntities(open);
  const touring = useTour(s => s.active);
  const troubled = useApp(s => s.chainSync).length > 0;
  const network = wallet.frame?.activeEntity?.core?.config.jurisdiction;
  const current = network?.name ?? wallet.jurisdiction;
  const badge = getJurisdictionBadgeInfo(current, network?.chainId);
  const env = getEmbeddedEnv();
  const rows = open ? networkChoices({
    connected: [...(env?.state.jReplicas.keys() ?? [])],
    published: env ? publishedNetworks() : [],
    entities,
    activeEntityId: wallet.entityId,
    isCompany: isNumbered,
  }) : [];
  const refusal = ({ name, state }: NetworkChoice): string | undefined =>
    state === 'closed' ? 'Not open yet'
      : state === 'none' && isTronChainId(Number(env?.state.jReplicas.get(name)?.chainId)) ? 'You have no wallet here' : undefined;
  const choose = (name: string): void => {
    const row = rows.find(entry => entry.name === name);
    if (row?.entityId) switchTo(row.entityId);
    else navigate('/ownership', { state: { network: name } });
  };
  return (
    <div className="network">
      <Picker
        label="Network"
        className="network-button"
        testId="jurisdiction-banner"
        optionTestId="network-option"
        choices={rows.map(row => ({
          id: row.name,
          mark: <NetworkMark name={row.name} size={32} />,
          name: shownName(row.name),
          note: row.label ?? NOTES[row.state],
          refused: refusal(row),
        }))}
        value={current}
        onChange={choose}
        onOpenChange={setOpen}
        placeholder={badge?.name ?? 'Loading the network…'}
        empty="Loading your networks…"
        face={(
          <>
            {badge ? <NetworkMark name={current} size={22} /> : null}
            <span>{badge?.name ?? <Loading size="line" label="Loading the network…" />}</span>
            {troubled ? <i className="late" /> : null}
          </>
        )}
        foot={close => (
          <>
            <BrowserSafety demo={isDemoNetwork([network?.chainId])} />
            <button type="button" className="btn" data-testid="wallet-tutorial" onClick={() => { close(); setTourActive(!touring); }}>
              {touring ? 'Close tutorial' : 'Tutorial'}
            </button>
            <details data-testid="jurisdiction-stack">
              <summary>Contracts of {badge?.name ?? 'this network'}</summary>
              <p className="note">This network enforces the rules. Every network has its own XLN contracts and its own people in charge of them.</p>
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
    <p key={index} className="notice" role="status" data-testid="chain-sync" data-state={view.state}>{chainSyncText(view)}</p>
  ));
}
