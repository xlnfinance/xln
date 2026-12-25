import type { MouseEvent } from 'react';
import { Link } from 'react-router-dom';
import { formatUsd, formatUsdMinor } from '../../runtime/format';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { claimsUsd, isUsdStable, usdOf } from '../../runtime/financial/prices';
import { useApp } from '../../runtime/store';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountView, EntityCore, WalletView } from '../../runtime/views';
import { Icon } from '../Icons';
import { letOwe, manageHref } from '../account/manage-parts';
import { Identicon } from '../Identicon';
import { TokenMark } from '../Marks';
import { accountPosition, addPositions, cappedPosition, claimLine, claimPosition, tokenPosition, usdText } from '../rcpan/position';
import { creditNotes, limitNotes, VisualValue } from '../value/VisualValue';
import { tokenWaits, useAccountWaits, type Wait } from '../value/waits';
import { rowAmount, tokenMoney } from './money';
import '../../styles/holdings.css';

/** Width of the logo of a token in every list of Home. */
export const LOGO = 20;

export const nameOf = (tokenId: number, catalog?: readonly TokenCatalogEntry[]): string => {
  const { symbol, verified } = getTokenMeta(tokenId, catalog);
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

/** Savings or a loan can be in a token in which no payment ever passed. */
const tokensOf = (account: AccountView, lending: ReadonlyMap<number, bigint>, shows: (tokenId: number) => boolean) =>
  [...new Set([...account.tokens.map(token => token.tokenId), ...lending.keys()])].sort((a, b) => a - b)
    .map(tokenId => ({ tokenId, token: account.tokens.find(entry => entry.tokenId === tokenId), lent: lending.get(tokenId) ?? 0n }))
    .filter(({ tokenId, token, lent }) => shows(tokenId) || Boolean(token?.signed) || lent !== 0n);

function TokenRows({ wallet, account, rows, catalog, waits }: {
  wallet: Owner; account: AccountView; rows: ReturnType<typeof tokensOf>; catalog: readonly TokenCatalogEntry[]; waits: readonly Wait[];
}) {
  return rows.map(({ tokenId, token, lent }) => {
    const { symbol } = getTokenMeta(tokenId, catalog);
    const money = tokenMoney(tokenId, catalog);
    const amount = rowAmount(tokenId, (token?.signed ?? 0n) + lent, catalog);
    // The only token of an Account is the whole Account: its dollars stand one line above.
    const only = rows.length === 1 ? amount.under : null;
    const line = token ? cappedPosition(token, account.disputed, account.creditorPolicy ?? null) : null;
    const exact = (value: bigint) => `${money(value)} ${symbol}`;
    const parts = [token ? tokenPosition(token, account, catalog) : null, lent === 0n ? null : claimPosition(tokenId, lent, catalog)].filter(part => part !== null);
    return (
      <div key={tokenId} data-testid={`token-row-${symbol}`}>
        <VisualValue
          name={nameOf(tokenId, catalog)} picture={<TokenMark tokenId={tokenId} size={LOGO} catalog={catalog} />}
          {...(only === null ? amount : { value: only, written: isUsdStable(tokenId, catalog) })}
          position={parts.length > 0 ? addPositions(parts) : null}
          native={{
            position: addPositions([...(line ? [line] : []), claimLine(lent)]),
            format: exact,
          }}
          waits={tokenWaits(waits, tokenId, false)}
          remember={`${wallet.entityId}:${account.counterpartyId}:${tokenId}`}
          dispute={{ wallet, accounts: [account], tokenId, catalog }}
          notes={[...(line ? limitNotes(account, line, exact) : []), ...claimNotes(lent > 0n ? exact(lent) : null, lent < 0n ? exact(-lent) : null)]}
        />
      </div>
    );
  });
}

/** The Entity whose Account it is: the active one, or the one of this wallet on another network. */
type Owner = Pick<WalletView, 'entityId' | 'signerId' | 'jurisdiction'>;

/** Another network brings its own tokens, and `enter` makes its Entity the active one before a link opens its page. */
export function AccountCard({ wallet, core, account, sums, shows, elsewhere }: {
  wallet: Owner; core: EntityCore | null | undefined; account: AccountView; sums: boolean; shows: (tokenId: number) => boolean;
  elsewhere?: { catalog: readonly TokenCatalogEntry[]; enter: () => void };
}) {
  const active = useApp(s => s.tokenCatalog);
  const catalog = elsewhere?.catalog ?? active;
  const waits = useAccountWaits(account, wallet.entityId, core, catalog);
  const claims = walletLendingBalance({ accounts: [account] });
  const saved = claimsUsd([...claims].filter(([, amount]) => amount > 0n), catalog);
  const borrowed = claimsUsd([...claims].filter(([, amount]) => amount < 0n), catalog);
  const to = `/accounts/${account.counterpartyId}`;
  const picture = <Identicon id={account.counterpartyId} size="row" />;
  const tag = account.isHub ? <span className="hold-tag">hub</span> : null;
  const sub = <>{account.disputed ? <Icon name="shield" size={12} /> : <i className="hold-state" aria-hidden="true" />}{accountState(account)}</>;
  const own = accountPosition(account, catalog);
  const limit = account.creditorPolicy?.usdCreditLimitMinor ?? null;
  const rows = tokensOf(account, claims, shows);
  const enter = elsewhere
    ? (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.defaultPrevented) {
          elsewhere.enter();
        }
      }
    : undefined;
  return (
    <article data-testid={elsewhere ? 'network-account-row' : 'account-row'} data-counterparty-id={account.counterpartyId}>
      {sums ? (
        <VisualValue
          size="account" name={account.label} picture={picture} tag={tag} sub={sub}
          value={formatUsd(account.tokens.reduce((sum, token) => sum + usdOf(token.tokenId, token.signed, catalog), 0) + saved + borrowed)}
          position={addPositions([own, ...[...claims].flatMap(([id, amount]) => claimPosition(id, amount, catalog) ?? [])])}
          waits={waits}
          remember={`${wallet.entityId}:${account.counterpartyId}`}
          ownBar={rows.length > 0 ? 'closed' : 'always'}
          notes={[
            ...(account.dispute === 'closed' ? ['This Account closed for good after a dispute. Connect another one to pay and receive.']
              : creditNotes(account.label, own, usdText, limit === null ? null : formatUsdMinor(limit))),
            ...(account.disputed && account.dispute !== 'closed' ? ['This Account is frozen by a dispute. No payment can pass through it.'] : []),
            ...claimNotes(saved > 0 ? formatUsd(saved) : null, borrowed < 0 ? formatUsd(-borrowed) : null),
            `${account.isHub ? 'Payment hub' : 'Account'}${wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''}`,
          ]}
          dispute={{ wallet, accounts: [account], catalog }}
          actions={
            <>
              <Link className="btn" to={to} onClick={enter} data-testid="account-open">Open {account.label}</Link>
              {account.dispute === 'none' ? <Link className="btn" to={manageHref(account.counterpartyId, 'extend')} onClick={enter} data-testid="account-credit-lines">{letOwe(account.label)}</Link> : null}
              <Link className="btn" to={manageHref(account.counterpartyId, 'all')} onClick={enter} data-testid="account-manage-open">Manage</Link>
            </>
          }
        >
          <TokenRows wallet={wallet} account={account} rows={rows} catalog={catalog} waits={waits} />
        </VisualValue>
      ) : (
        // The person hid the balances of Accounts, so there is nothing to open here and the line leads to the Account.
        <Link className="hold-link" to={to} onClick={enter} data-testid="account-open">
          {picture}<span className="vv-name"><span>{account.label}{tag}</span><span className="vv-sub">{sub}</span></span>
        </Link>
      )}
    </article>
  );
}
