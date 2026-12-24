import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { formatAmount, formatUsd, formatUsdMinor } from '../../runtime/format';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { allowanceNote } from '../../runtime/financial/external';
import { nativeGasAsset } from '../../runtime/financial/move';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { useApp } from '../../runtime/store';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountView, PlaceRow, WalletView } from '../../runtime/views';
import { Icon } from '../Icons';
import { letOwe, manageHref } from '../account/manage-parts';
import { Identicon } from '../Identicon';
import { CoinMark, TokenMark } from '../Marks';
import { accountPosition, addPositions, cappedPosition, cashPosition, claimLine, claimPosition, coinPosition, tokenPosition, usdText } from '../rcpan/position';
import { creditNotes, ValueHead, VisualValue } from '../value/VisualValue';
import { rowMoney, tokenMoney } from './money';
import '../../styles/holdings.css';

const LOGO = 20;

function Group({ id, title, sum, legend, children }: {
  id: 'accounts' | 'reserve' | 'onchain'; title: string; sum: number | null; legend: boolean; children: ReactNode;
}) {
  return (
    <section data-testid={id === 'accounts' ? 'home-accounts' : `holdings-${id}`} aria-label={title}>
      <ValueHead title={title} {...(sum === null ? {} : { sum: formatUsd(sum) })} legend={legend} />
      {children}
    </section>
  );
}

const nameOf = (tokenId: number): string => {
  const { symbol, verified } = getTokenMeta(tokenId);
  return verified === true ? symbol : 'New asset';
};

/** The state in one plain word or sentence. A dispute gets a small mark, never a colour. */
const accountState = (account: AccountView): string =>
  account.dispute === 'closed' ? 'Closed after dispute'
    : account.disputed ? 'Dispute in progress'
      : account.settlement !== 'none' ? 'Settlement in progress'
        : 'Open';

/** Savings and loans are inside the figures of a row, so the row says how much of them they are. */
const claimNotes = (savings: string | null, loan: string | null): string[] =>
  [savings ? `Unsecured money includes ${savings} of savings.` : '', loan ? `What you owe includes a loan of ${loan}.` : ''].filter(Boolean);

function TokenRows({ wallet, account, shows }: { wallet: WalletView; account: AccountView; shows: (tokenId: number) => boolean }) {
  const catalog = useApp(s => s.tokenCatalog);
  const lending = walletLendingBalance({ accounts: [account] });
  // Savings or a loan can be in a token in which no payment ever passed.
  const ids = [...new Set([...account.tokens.map(token => token.tokenId), ...lending.keys()])].sort((a, b) => a - b);
  return ids.map(tokenId => {
    const token = account.tokens.find(entry => entry.tokenId === tokenId);
    const lent = lending.get(tokenId) ?? 0n;
    if (!shows(tokenId) && !token?.signed && lent === 0n) return null;
    const { symbol } = getTokenMeta(tokenId);
    const money = tokenMoney(tokenId);
    const parts = [token ? tokenPosition(token, account, catalog) : null, lent === 0n ? null : claimPosition(tokenId, lent, catalog)].filter(part => part !== null);
    return (
      <div key={tokenId} data-testid={`token-row-${symbol}`}>
        <VisualValue
          name={nameOf(tokenId)} picture={<TokenMark tokenId={tokenId} size={LOGO} />}
          value={rowMoney(tokenId)((token?.signed ?? 0n) + lent)}
          position={parts.length > 0 ? addPositions(parts) : null}
          native={{
            position: addPositions([...(token ? [cappedPosition(token, account.disputed, account.creditorPolicy ?? null)] : []), claimLine(lent)]),
            format: value => `${money(value)} ${symbol}`,
          }}
          remember={`${account.counterpartyId}:${tokenId}`}
          dispute={{ wallet, accounts: [account], tokenId }}
          notes={claimNotes(lent > 0n ? `${money(lent)} ${symbol}` : null, lent < 0n ? `${money(-lent)} ${symbol}` : null)}
        />
      </div>
    );
  });
}

export function AccountCard({ wallet, account, sums, shows }: {
  wallet: WalletView; account: AccountView; sums: boolean; shows: (tokenId: number) => boolean;
}) {
  const catalog = useApp(s => s.tokenCatalog);
  const claims = walletLendingBalance({ accounts: [account] });
  const saved = claimsUsd([...claims].filter(([, amount]) => amount > 0n));
  const borrowed = claimsUsd([...claims].filter(([, amount]) => amount < 0n));
  const to = `/accounts/${account.counterpartyId}`;
  const picture = <Identicon id={account.counterpartyId} size="row" />;
  const tag = account.isHub ? <span className="hold-tag">hub</span> : null;
  const sub = <>{account.disputed ? <Icon name="shield" size={12} /> : null}{accountState(account)}</>;
  const own = accountPosition(account, catalog);
  const limit = account.creditorPolicy?.usdCreditLimitMinor ?? null;
  return (
    <article className="hold-card" data-testid="account-row" data-counterparty-id={account.counterpartyId}>
      {sums ? (
        <VisualValue
          size="account" name={account.label} picture={picture} tag={tag} sub={sub}
          value={formatUsd(account.tokens.reduce((sum, token) => sum + usdOf(token.tokenId, token.signed), 0) + saved + borrowed)}
          position={addPositions([own, ...[...claims].flatMap(([id, amount]) => claimPosition(id, amount, catalog) ?? [])])}
          remember={account.counterpartyId}
          notes={[
            ...(account.dispute === 'closed' ? ['This Account closed for good after a dispute. Connect another one to pay and receive.']
              : creditNotes(account.label, own, usdText, limit === null ? null : formatUsdMinor(limit))),
            ...(account.disputed && account.dispute !== 'closed' ? ['This Account is frozen by a dispute. No payment can pass through it.'] : []),
            ...claimNotes(saved > 0 ? formatUsd(saved) : null, borrowed < 0 ? formatUsd(-borrowed) : null),
            `${account.isHub ? 'Payment hub' : 'Account'}${wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''}`,
          ]}
          dispute={{ wallet, accounts: [account] }}
          actions={
            <>
              <Link className="btn" to={to} data-testid="account-open">Open {account.label}</Link>
              {account.dispute === 'none' ? <Link className="btn" to={manageHref(account.counterpartyId, 'extend')} data-testid="account-credit-lines">{letOwe(account.label)}</Link> : null}
              <Link className="btn" to={manageHref(account.counterpartyId, 'all')} data-testid="account-manage-open">Manage</Link>
            </>
          }
        >
          <TokenRows wallet={wallet} account={account} shows={shows} />
        </VisualValue>
      ) : (
        // The person hid the balances of Accounts, so there is nothing to open here and the line leads to the Account.
        <Link className="hold-link" to={to} data-testid="account-open">
          {picture}<span className="vv-name"><span>{account.label}{tag}</span><span className="vv-sub">{sub}</span></span>
        </Link>
      )}
    </article>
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
                value={rowMoney(row.tokenId)(row.amount)}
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
        value={formatAmount(external.native, gas.decimals, 4)} position={coinPosition(gas, external.native)}
        remember="onchain:gas" notes={['For network fees, in your own address.']}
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
  const legend = places.accounts && wallet.accounts.length > 0 ? 'accounts' : places.reserve ? 'reserve' : places.onchain ? 'onchain' : null;
  return (
    <>
      <Group id="accounts" title="Accounts" sum={places.accounts ? accountsUsd : null} legend={legend === 'accounts'}>
        {wallet.accounts.map(account => (
          <AccountCard key={account.counterpartyId} wallet={wallet} account={account} sums={places.accounts} shows={shows} />
        ))}
        <button type="button" className="hold-card hold-add" onClick={onOpenAccount} data-testid="home-open-account">
          <Icon name="plus" size={16} />Open an Account
        </button>
      </Group>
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
