import { useMemo } from 'react';
import { getJurisdictionStackId } from '@xln/core/node/api/public/runtime-module';
import { servedEntities } from '../../runtime/entities';
import { useAdapterRead } from '../../runtime/hooks';
import { isNumbered } from '../../runtime/financial/ownership';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { MANAGE_ACCOUNTS_PAGE_SIZE } from '../../runtime/financial/manage-accounts';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { useSwapTokenCatalog } from '../../runtime/financial/swap-assets/catalog';
import { formatUsd } from '../../runtime/format';
import { networkChoices } from '../../runtime/network-choice';
import { useSwitchEntity } from '../../runtime/open-forms';
import { useApp } from '../../runtime/store';
import { projectAccountView, useEntityCore, type WalletAccountPage, type WalletView } from '../../runtime/views';
import { NetworkMark } from '../Marks';
import { ValueHead } from '../value/VisualValue';
import { AccountCard } from './AccountCard';

type OtherNetwork = Readonly<{ name: string; entityId: string; signerId: string; stack: string }>;

/** The Entity that the network menu would open on every other network of this wallet. */
export function otherNetworks(wallet: Pick<WalletView, 'entityId' | 'jurisdiction' | 'summaries'>): OtherNetwork[] {
  const served = networkChoices({
    connected: [], published: [], entities: servedEntities(wallet.summaries), activeEntityId: wallet.entityId, isCompany: isNumbered,
  });
  return served.flatMap(({ name, entityId }) => {
    const summary = entityId && name !== wallet.jurisdiction
      ? wallet.summaries.find(entry => entry.signerId && entry.entityId.toLowerCase() === entityId) : undefined;
    return summary?.signerId && entityId
      ? [{ name, entityId, signerId: summary.signerId, stack: getJurisdictionStackId(summary.jurisdiction) }] : [];
  });
}

export const useOtherNetworks = (wallet: WalletView): OtherNetwork[] =>
  useMemo(() => (wallet.jurisdiction ? otherNetworks(wallet) : []), [wallet]);

/** The Accounts of this wallet on another network, under the name of that network. They are not in the total, which is of one network. */
export function NetworkAccounts({ wallet, network, showZero }: { wallet: WalletView; network: OtherNetwork; showZero: boolean }) {
  const { entityId, signerId, name, stack } = network;
  const places = useApp(s => s.places);
  const switchTo = useSwitchEntity();
  const query = useMemo(() => ({ accountsLimit: MANAGE_ACCOUNTS_PAGE_SIZE }), []);
  const page = useAdapterRead<WalletAccountPage>(`entity/${entityId}/accounts`, query).data;
  const core = useEntityCore(entityId);
  const tokens = useSwapTokenCatalog(entityId, signerId, stack);
  if (!page?.items.length || !core) return null;
  const total = page.totalItems ?? page.items.length;
  const accounts = page.items.flatMap(doc => projectAccountView(doc, entityId, wallet.names, wallet.hubs, core.jBatchState?.batch ?? null) ?? []);
  // Numbers of tokens repeat between networks, so nothing is priced before the list of this network is read.
  const sums = places.accounts && tokens.ready;
  const usd = accounts.reduce((sum, account) =>
    sum + account.tokens.reduce((part, token) => part + usdOf(token.tokenId, token.signed, tokens.catalog), 0), claimsUsd(walletLendingBalance({ accounts }), tokens.catalog));
  return (
    <section data-testid="home-network-accounts" data-network={name} aria-label={`Accounts on ${name}`}>
      <ValueHead title={`Accounts on ${name}`} mark={<NetworkMark name={name} size={20} />} {...(sums ? { sum: formatUsd(usd) } : {})} scale={sums} />
      <div className="hold-card">
        {accounts.map(account => (
          <AccountCard
            key={account.counterpartyId} wallet={{ entityId, signerId, jurisdiction: name }} core={core} account={account} sums={sums} shows={() => showZero}
            elsewhere={{ catalog: tokens.catalog, enter: () => switchTo(entityId, null) }}
          />
        ))}
      </div>
      {places.accounts && tokens.error ? <p className="note" role="status">{tokens.error}</p> : null}
      {places.accounts ? <p className="note">{`The total above is of ${wallet.jurisdiction}, without these Accounts.`}</p> : null}
      {total > accounts.length ? <p className="note">{`${accounts.length} of ${total} Accounts on ${name} are shown. Choose this network to see all of them.`}</p> : null}
    </section>
  );
}
