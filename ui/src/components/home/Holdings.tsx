import type { ReactNode } from 'react';
import { getAssetValueUsd } from '$lib/components/Entity/assets/entity-asset-values';
import { formatAmount, formatUsd } from '../../runtime/format';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { allowanceNote } from '../../runtime/financial/external';
import { nativeGasAsset } from '../../runtime/financial/move';
import { claimsUsd } from '../../runtime/financial/prices';
import { useApp } from '../../runtime/store';
import { getTokenMeta } from '../../runtime/token-meta';
import type { PlaceRow, WalletView } from '../../runtime/views';
import { Icon } from '../Icons';
import { CoinMark, TokenMark } from '../Marks';
import { cashPosition, coinPosition } from '../rcpan/position';
import { MONEY_WORDS } from '../money-words';
import { ValueHead, ValueKey, VisualValue } from '../value/VisualValue';
import { AccountCard, LOGO, nameOf } from './AccountCard';
import { NetworkAccounts, useOtherNetworks } from './NetworkAccounts';
import { rowAmount, tokenMoney } from './money';
import '../../styles/holdings.css';

function Group({ id, title, sum, legend, children }: {
  id: 'accounts' | 'reserve' | 'onchain'; title: string; sum: number | null; legend: boolean; children: ReactNode;
}) {
  const plainBars = useApp(s => s.plainBars);
  return (
    <section data-testid={id === 'accounts' ? 'home-accounts' : `holdings-${id}`} aria-label={title}>
      <ValueHead title={title} {...(sum === null ? {} : { sum: formatUsd(sum) })} legend={legend} scale={id !== 'accounts' && plainBars} />
      {children}
    </section>
  );
}

function Place({ id, title, note, more, usd, rows, showZero, legend, children }: {
  id: 'reserve' | 'onchain'; title: string; note: string; more?: (tokenId: number) => string | null; usd: number; rows: PlaceRow[]; showZero: boolean; legend: boolean; children?: ReactNode;
}) {
  const catalog = useApp(s => s.tokenCatalog);
  const shown = rows.filter(row => showZero || row.amount !== 0n || row.pending !== 0n);
  return (
    <Group id={id} title={title} sum={usd} legend={legend}>
      <div className="hold-card">
        {shown.map(row => {
          const money = tokenMoney(row.tokenId);
          const { symbol } = getTokenMeta(row.tokenId);
          return (
            <div key={`${row.jurisdiction}-${row.tokenId}`} data-testid={`token-row-${symbol}`}>
              <VisualValue
                plain name={nameOf(row.tokenId)} picture={<TokenMark tokenId={row.tokenId} size={LOGO} />}
                sub={row.pending > 0n ? `${money(row.pending)} depositing` : null}
                {...rowAmount(row.tokenId, row.amount)}
                position={cashPosition(row.tokenId, row.amount, row.pending, catalog)}
                remember={`${id}:${row.tokenId}`}
                notes={[`${money(row.amount)} ${symbol}. ${note}`, more?.(row.tokenId) ?? ''].filter(Boolean)}
              />
            </div>
          );
        })}
        {children}
        {shown.length === 0 ? <p className="hold-none note">No tokens here yet.</p> : null}
      </div>
    </Group>
  );
}

/** The coin for network fees is part of the total balance, so the list must show it too. */
function GasRow() {
  const external = useApp(s => s.externalWallet);
  if (!external?.native) return null;
  const gas = nativeGasAsset(external.chainId);
  return (
    <div data-testid="home-gas">
      <VisualValue
        plain name={gas.symbol} picture={<CoinMark symbol={gas.symbol} size={LOGO} />}
        value={formatUsd(getAssetValueUsd(external.native, gas))} under={`${formatAmount(external.native, gas.decimals, 4)} ${gas.symbol}`} position={coinPosition(gas, external.native)}
        remember="onchain:gas" notes={['For Jurisdiction fees, in your own address.']}
      />
    </div>
  );
}

/** The wallet by who holds the money: first the other side of every Account with its tokens, then the reserve, then the own address. */
export function Holdings({ wallet, showZero, onOpenAccount }: { wallet: WalletView; showZero: boolean; onOpenAccount: () => void }) {
  const places = useApp(s => s.places);
  const external = useApp(s => s.externalWallet);
  const allowance = (tokenId: number) => {
    const row = external?.rows.find(entry => entry.tokenId === tokenId);
    return row ? allowanceNote(row) : null;
  };
  const active = new Set(wallet.totals.filter(total => total.active).map(total => total.tokenId));
  const shows = (tokenId: number) => showZero || active.has(tokenId);
  const on = wallet.jurisdiction ? ` on ${wallet.jurisdiction}` : '';
  const accountsUsd = wallet.usd.receivable - wallet.usd.owed + claimsUsd(walletLendingBalance(wallet));
  const networks = useOtherNetworks(wallet);
  const legend = places.accounts && wallet.accounts.length > 0 ? 'accounts' : places.reserve ? 'reserve' : places.onchain ? 'onchain' : null;
  const moving = wallet.usd.pending > 0 || wallet.accounts.some(account => account.tokens.some(token => token.derived.inTotalHold > 0n));
  return (
    <>
      {/* Reserve and External on-chain are green too, so green has the word that holds for all three. */}
      {places.accounts && wallet.accounts.length > 0 ? <ValueKey secured={MONEY_WORDS.network} moving={moving} /> : null}
      <Group id="accounts" title="Accounts" sum={places.accounts ? accountsUsd : null} legend={legend === 'accounts'}>
        <div className="hold-card">
          {wallet.accounts.map(account => (
            <AccountCard key={account.counterpartyId} wallet={wallet} core={wallet.frame?.activeEntity?.core} account={account} sums={places.accounts} shows={shows} />
          ))}
          <button type="button" className="hold-add" onClick={onOpenAccount} data-testid="home-open-account">
            <Icon name="plus" size={16} />Open an Account
          </button>
        </div>
      </Group>
      {networks.map(network => <NetworkAccounts key={network.entityId} wallet={wallet} network={network} showZero={showZero} />)}
      {places.reserve ? (
        <Place id="reserve" title="Reserve" note={`Held for you in the xln contract${on}.`} usd={wallet.usd.reserve} rows={wallet.reserves} showZero={showZero} legend={legend === 'reserve'} />
      ) : null}
      {places.onchain ? (
        <Place id="onchain" title="External on-chain" note={`In your own address${on}.`} more={allowance} usd={wallet.usd.onchain} rows={wallet.onchain} showZero={showZero} legend={legend === 'onchain'}>
          <GasRow />
        </Place>
      ) : null}
    </>
  );
}
