import { asTokenId } from '@xln/core/protocol/units';
import { receiveLane } from '../../runtime/financial/receive-capacity';
import { Bar } from '../Bars';
import { Row } from '../Row';
import { AccountBalance } from './AccountBalance';
import { Icon } from '../Icons';
import { CoinMark, TokenMark } from '../Marks';
import { useApp } from '../../runtime/store';
import { formatAmount, formatMoney, formatUsd } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { hasDollarRate, isUsdStable, usdOf } from '../../runtime/financial/prices';
import { nativeGasAsset } from '../../runtime/financial/move';
import { getAssetValueUsd } from '@xln/frontend/lib/components/Entity/assets/entity-asset-values';
import type { AccountView, TokenTotals, WalletView } from '../../runtime/views';
import { Identicon } from '../Identicon';

/** Native gas is part of the total balance, so the list must show it too. */
export function GasRow() {
  const external = useApp(s => s.externalWallet);
  const shown = useApp(s => s.places.onchain);
  if (!shown || !external?.native) return null;
  const gas = nativeGasAsset(external.chainId);
  return (
    <div className="row" data-testid="home-gas">
      <div className="rt">
        <CoinMark symbol={gas.symbol} />
        <span className="tx">
          <span className="t">{gas.symbol}</span>
          <span className="s">For network fees, in your own address</span>
        </span>
        <span className="r">
          <span className="v num">{formatAmount(external.native, gas.decimals, 4)}</span>
          <span className="u num">≈ {formatUsd(getAssetValueUsd(external.native, gas))}</span>
        </span>
      </div>
    </div>
  );
}

/** Exact amounts of one token; whole cents of a dollar stable read as money. */
export const tokenMoney = (tokenId: number) => (value: bigint): string => {
  const meta = getTokenMeta(tokenId);
  // Fresh shares arrive before their name and decimals are read: a guessed scale would show a wrong amount.
  if (meta.verified !== true) return '…';
  return isUsdStable(tokenId) && value % 10n ** BigInt(Math.max(0, meta.decimals - 2)) === 0n
    ? formatMoney(value, meta.decimals)
    : formatAmount(value, meta.decimals, meta.decimals);
};

type Places = ReturnType<typeof useApp.getState>['places'];

/** What this token is worth to the wallet in the places that the person chose to see. */
export const visibleNet = (total: TokenTotals, lending: bigint, places: Places): bigint =>
  (places.onchain ? total.onchain : 0n) + (places.reserve ? total.reserve : 0n) + (places.accounts ? total.receivable + total.owed + lending : 0n);

export const dollarEstimate = (tokenId: number, amount: bigint): string =>
  isUsdStable(tokenId) || !hasDollarRate(asTokenId(tokenId)) ? '' : `≈ ${formatUsd(usdOf(tokenId, amount))}`;

export function TokenRow({
  total,
  lending,
  wallet,
  open,
  onToggle,
  onAccount,
}: {
  total: TokenTotals;
  lending: bigint;
  wallet: WalletView;
  open: boolean;
  onToggle: () => void;
  onAccount: (counterpartyId: string) => void;
}) {
  const places = useApp(s => s.places);
  const meta = getTokenMeta(total.tokenId);
  const money = tokenMoney(total.tokenId);
  const segments = [
    { usd: places.onchain ? usdOf(total.tokenId, total.onchain) : 0, kind: 'onchain' as const },
    { usd: places.reserve ? usdOf(total.tokenId, total.reserve) : 0, kind: 'reserve' as const },
    { usd: places.reserve ? usdOf(total.tokenId, total.pending) : 0, kind: 'pend' as const },
    { usd: places.accounts ? usdOf(total.tokenId, total.secured) : 0, kind: 'coll' as const },
    { usd: places.accounts ? usdOf(total.tokenId, total.risk) : 0, kind: 'risk' as const },
  ];
  const net = visibleNet(total, lending, places);
  const owed = (total.owed < 0n ? -total.owed : 0n) + (lending < 0n ? -lending : 0n);
  const accounts = wallet.accounts.filter(account => account.tokens.some(token => token.tokenId === total.tokenId));

  return (
    <div className="row" data-testid={`token-row-${meta.symbol}`}>
      <button type="button" onClick={onToggle} aria-expanded={open}>
        <span className="rt">
          <TokenMark tokenId={total.tokenId} />
          <span className="tx">
            <span className="t">{meta.verified === true ? meta.symbol : 'New asset'}</span>
            <span className="s">
              {meta.verified === true ? meta.name : 'Reading its name from the chain…'}
              {places.accounts && owed > 0n ? (
                <>
                  {' · '}
                  <span className="st-debt num">you owe {money(owed)}</span>
                </>
              ) : null}
            </span>
          </span>
          <span className="r">
            <span className="v num" data-testid={`token-net-${meta.symbol}`}>
              {money(net)}
            </span>
            <span className="u num">
              {dollarEstimate(total.tokenId, net)}
              {places.reserve && total.pending > 0n ? (
                <> +{money(total.pending)} pending</>
              ) : null}
            </span>
          </span>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={16} />
        </span>
        <span className="rb">
          <Bar segments={segments} />
        </span>
      </button>
      {open && (
        <div className="fade-in">
          {places.onchain &&
            wallet.onchain
              .filter(row => row.tokenId === total.tokenId)
              .map(row => (
                <div key={`onchain-${row.jurisdiction}`} className="sub">
                  <div className="rt">
                    <span className="tx">
                      <span className="t">Jurisdiction{row.jurisdiction ? ` · ${row.jurisdiction}` : ''}</span>
                      <span className="s">In your own address</span>
                    </span>
                    <span className="r">
                      <span className="v num">{money(row.amount)}</span>
                    </span>
                  </div>
                  <div className="rb">
                    <Bar segments={[{ usd: usdOf(total.tokenId, row.amount), kind: 'onchain' }]} height={4} />
                  </div>
                </div>
              ))}
          {places.reserve &&
            wallet.reserves
              .filter(row => row.tokenId === total.tokenId)
              .map(row => (
                <div key={`reserve-${row.jurisdiction}`} className="sub">
                  <div className="rt">
                    <span className="tx">
                      <span className="t">Reserve{row.jurisdiction ? ` · ${row.jurisdiction}` : ''}</span>
                      <span className="s">
                        Held in the XLN contract
                        {row.pending > 0n ? (
                          <>
                            {' · '}
                            <span className="num">{money(row.pending)} depositing</span>
                          </>
                        ) : null}
                      </span>
                    </span>
                    <span className="r">
                      <span className="v num">{money(row.amount)}</span>
                    </span>
                  </div>
                  <div className="rb">
                    <Bar
                      segments={[
                        { usd: usdOf(total.tokenId, row.amount), kind: 'reserve' },
                        { usd: usdOf(total.tokenId, row.pending), kind: 'pend' },
                      ]}
                      height={4}
                    />
                  </div>
                </div>
              ))}
          {places.accounts &&
            accounts.map(account => {
              const token = account.tokens.find(entry => entry.tokenId === total.tokenId);
              if (!token) return null;
              return (
                <button
                  key={account.counterpartyId}
                  type="button"
                  className="sub wallet-account"
                  style={{ width: '100%', textAlign: 'left', display: 'block' }}
                  onClick={() => onAccount(account.counterpartyId)}
                >
                  <div className="rt">
                    <span className="tx">
                      <span className="t">
                        <Identicon id={account.counterpartyId} size="line" />
                        {account.label}
                        {account.isHub ? <span className="chip hub">Payment hub</span> : null}
                        {wallet.jurisdiction ? <span className="faint">· {wallet.jurisdiction}</span> : null}
                      </span>
                      {token.signed < 0n ? <span className="s">Your debt on this account</span> : null}
                    </span>
                    <span className="r">
                      <span className="v num">
                        {money(token.signed)} {meta.symbol}
                      </span>
                    </span>
                    <Icon name="chevronRight" size={16} />
                  </div>
                  <AccountBalance
                    closed={account.dispute === 'closed'} disputed={account.disputed} token={token}
                    receiveCapacity={receiveLane(token, account.creditorPolicy).incoming}
                    symbol={meta.symbol} money={money}
                  />
                </button>
              );
            })}
        </div>
      )}
    </div>
  );
}

/** `place` and `net` are for Pro, where the line heads the tokens of the Account. */
export function AccountRow({ account, place, net, onClick }: { account: AccountView; place?: string; net?: number; onClick: () => void }) {
  const status = account.dispute === 'closed'
    ? 'Closed after dispute'
    : account.disputed
    ? 'Dispute in progress'
    : account.settlement !== 'none'
      ? 'Settlement in progress'
      : null;
  return (
    <Row
      testId="account-row"
      counterpartyId={account.counterpartyId}
      onOpen={onClick}
      lead={<Identicon id={account.counterpartyId} />}
      title={account.label}
      note={[place, status].filter(Boolean).join(' · ')}
      value={net === undefined ? null : <span className="v num">{formatUsd(net)}</span>}
    />
  );
}
