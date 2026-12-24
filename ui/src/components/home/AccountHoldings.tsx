import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { claimsUsd, usdOf } from '../../runtime/financial/prices';
import { receiveLane } from '../../runtime/financial/receive-capacity';
import { walletLendingBalance } from '../../runtime/financial/lending-balance';
import { formatUsd } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { getTokenMeta } from '../../runtime/token-meta';
import type { AccountView, PlaceRow, WalletView } from '../../runtime/views';
import { Bar } from '../Bars';
import { TokenIcon } from '../TokenPicker';
import { AccountBalance } from './AccountBalance';
import { AccountRow, GasRow, tokenMoney } from './Balances';
import '../../styles/accounts.css';

function Holding({ tokenId, net, note, children }: { tokenId: number; net: bigint; note?: ReactNode; children: ReactNode }) {
  const meta = getTokenMeta(tokenId);
  return (
    <div className="holding" data-testid={`token-row-${meta.symbol}`}>
      <div className="holding-token">
        <TokenIcon tokenId={tokenId} />
        <span>{meta.verified === true ? meta.symbol : 'New asset'}</span>
        <b className="num">{tokenMoney(tokenId)(net)}</b>
        {note ? <p className="note num">{note}</p> : null}
      </div>
      {children}
    </div>
  );
}

function AccountTokens({ account, shows }: { account: AccountView; shows: (tokenId: number) => boolean }) {
  const lending = walletLendingBalance({ accounts: [account] });
  // Savings or a loan can be in a token in which no payment ever passed.
  const ids = [...new Set([...account.tokens.map(token => token.tokenId), ...lending.keys()])].sort((a, b) => a - b);
  return ids.map(tokenId => {
    const token = account.tokens.find(entry => entry.tokenId === tokenId);
    const lent = lending.get(tokenId) ?? 0n;
    if (!shows(tokenId) && !token?.signed && lent === 0n) return null;
    const { symbol } = getTokenMeta(tokenId);
    const money = tokenMoney(tokenId);
    return (
      <Holding
        key={tokenId}
        tokenId={tokenId}
        net={(token?.signed ?? 0n) + lent}
        note={lent === 0n ? null : `${lent > 0n ? 'Savings' : 'Loan'} ${money(lent > 0n ? lent : -lent)} ${symbol}`}
      >
        {token ? (
          <AccountBalance
            closed={account.dispute === 'closed'} disputed={account.disputed} token={token}
            receiveCapacity={receiveLane(token, account.creditorPolicy).incoming} symbol={symbol} money={money}
          />
        ) : null}
      </Holding>
    );
  });
}

function Place({ id, title, note, usd, kind, rows, showZero, children }: {
  id: string; title: string; note: string; usd: number; kind: 'reserve' | 'onchain'; rows: PlaceRow[]; showZero: boolean; children?: ReactNode;
}) {
  return (
    <section className="holdings" data-testid={id}>
      <header className="holdings-place">
        <i className={`sw c-${kind}`} />
        <div><h4>{title}</h4><p className="note">{note}</p></div>
        <b className="num">{formatUsd(usd)}</b>
      </header>
      {rows.filter(row => showZero || row.amount !== 0n || row.pending !== 0n).map(row => (
        <Holding
          key={`${row.jurisdiction}-${row.tokenId}`}
          tokenId={row.tokenId}
          net={row.amount}
          note={row.pending > 0n ? `${tokenMoney(row.tokenId)(row.pending)} depositing` : null}
        >
          <Bar segments={[{ usd: usdOf(row.tokenId, row.amount), kind }, { usd: usdOf(row.tokenId, row.pending), kind: 'pend' }]} />
        </Holding>
      ))}
      {children}
    </section>
  );
}

/** Pro reads the wallet by who holds the money: first the other side, then what it holds, token by token. */
export function AccountHoldings({ wallet, showZero, onConnect }: { wallet: WalletView; showZero: boolean; onConnect: () => void }) {
  const navigate = useNavigate();
  const places = useApp(s => s.places);
  const active = new Set(wallet.totals.filter(total => total.active).map(total => total.tokenId));
  const shows = (tokenId: number) => showZero || active.has(tokenId);
  const on = wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : '';
  return (
    <>
      <section data-testid="home-accounts" aria-label="Accounts">
        {wallet.accounts.map(account => (
          <article key={account.counterpartyId} className="holdings">
            <AccountRow
              account={account}
              place={`${account.isHub ? 'Payment hub' : 'Account'}${on}`}
              {...(places.accounts ? {
                net: account.tokens.reduce((sum, token) => sum + usdOf(token.tokenId, token.signed), claimsUsd(walletLendingBalance({ accounts: [account] }))),
              } : {})}
              onClick={() => navigate(`/accounts/${account.counterpartyId}`)}
            />
            {places.accounts ? <AccountTokens account={account} shows={shows} /> : null}
          </article>
        ))}
        <button type="button" className="btn quiet sm" onClick={onConnect} data-testid="home-open-account">
          Connect another account
        </button>
      </section>
      {places.reserve ? (
        <Place id="holdings-reserve" title="Reserve" note={`Held for you in the XLN contract${on}`} usd={wallet.usd.reserve} kind="reserve" rows={wallet.reserves} showZero={showZero} />
      ) : null}
      {places.onchain ? (
        <Place id="holdings-onchain" title="Jurisdiction wallet" note={`In your own address${on}`} usd={wallet.usd.onchain} kind="onchain" rows={wallet.onchain} showZero={showZero}>
          <GasRow />
        </Place>
      ) : null}
    </>
  );
}
