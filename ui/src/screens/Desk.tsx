import { useEffect, useMemo } from 'react';
import { PageHead } from '../components/PageHead';
import { useNavigate } from 'react-router-dom';
import { Bar, DeltaBar, Legend } from '../components/Bars';
import { EntitySwitcher } from '../components/EntitySwitcher';
import { Icon } from '../components/Icons';
import { useWalletSkin } from '../components/home/useWalletSkin';
import { WalletActions } from '../components/home/WalletActions';
import { Orderbook } from '../components/Orderbook';
import { PendingBatch } from '../components/PendingBatch';
import { useApp } from '../runtime/store';
import { formatLimit, formatMoney, formatSigned, formatUsd } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { usdOf } from '../runtime/financial/prices';
import { walletPositionUsd } from '../runtime/financial/lending-balance';
import { useOrderbook } from '../runtime/financial/orderbook';
import { USER_ACTIVITY_TYPES, useMovements } from '../runtime/financial/movements';
import { usePartialBalance, useWallet } from '../runtime/views';
import { ActivityRow } from '../components/history/ActivityRow';
import { Loading } from '../components/Loading';

const USDC = 1;
const WETH = 2;

/**
 * The dense console for a wide screen: every lane of every account in one
 * table at the shared money scale, the hub's book beside it, the last
 * movements under it. Same data as Home, nothing folded away.
 */
export function Desk() {
  const navigate = useNavigate();
  const skin = useWalletSkin();
  const ready = useApp(s => s.commandReady);
  const entityId = useApp(s => s.activeEntityId);
  const usdPerPx = useApp(s => s.usdPerPx);
  const proMode = useApp(s => s.proMode);
  const fitScale = useApp(s => s.fitScale);
  const wallet = useWallet(entityId);
  const partial = usePartialBalance(wallet);
  const accountIds = useMemo(() => wallet.accounts.map(account => account.counterpartyId), [wallet.accounts]);
  const recent = useMovements(entityId, USER_ACTIVITY_TYPES, 40, accountIds);
  const movements = recent.movements.filter(movement => !movement.technical).slice(0, 8);
  const hub = wallet.accounts.find(account => account.isHub && !account.disputed);
  const book = useOrderbook({
    hubId: hub?.counterpartyId ?? '',
    tokenA: WETH,
    tokenB: USDC,
    ownEntityId: wallet.entityId,
    summaries: wallet.summaries,
    baseDecimals: getTokenMeta(WETH).decimals,
    depth: 8,
  });

  const position = walletPositionUsd(wallet, usdOf);
  const lanes = useMemo(
    () => wallet.accounts.flatMap(account => account.tokens.map(token => ({ account, token }))),
    [wallet.accounts],
  );
  const largest = useMemo(
    () => Math.max(position.net, ...lanes.map(({ account, token }) => account.disputed ? 0 : usdOf(token.tokenId, token.derived.totalCapacity))),
    [position.net, lanes],
  );
  useEffect(() => fitScale(largest), [largest, fitScale]);

  const money = (tokenId: number, value: bigint): string => formatMoney(value, getTokenMeta(tokenId).decimals);

  return (
    <div className="screen fade-in" data-testid="desk">
      <PageHead
        title={<EntitySwitcher name={wallet.name} status={null} />}
        sub={
          <span className="num">
            Desk · <span className="kbd">⌘K</span> jump{proMode ? ` · frame #${wallet.frameHeight.toLocaleString('en-US')}` : ''} · 1 px = $
            {usdPerPx.toLocaleString('en-US')}
          </span>
        }
        actions={
          <div className="actions pills desk-actions">
            {!skin && <>
              <button type="button" className="btn primary" onClick={() => navigate('/pay')} data-testid="desk-pay">
                <Icon name="pay" size={15} /> Pay
              </button>
              <button type="button" className="btn" onClick={() => navigate('/receive')} data-testid="home-receive">
                <Icon name="receive" size={15} /> Receive
              </button>
              <button type="button" className="btn" onClick={() => navigate('/swap')} data-testid="home-swap">
                <Icon name="swap" size={15} /> Swap
              </button>
              <button type="button" className="btn" onClick={() => navigate('/move')}>
                <Icon name="arrow" size={15} /> Move
              </button>
            </>}
            <button type="button" className="btn" onClick={() => navigate('/assets#faucets')} data-testid="home-faucet">
              <Icon name="plus" size={15} /> Test money
            </button>
            <button type="button" className="btn quiet" onClick={() => useApp.getState().setDensity('comfort')} data-testid="desk-overview">
              Overview
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => navigate('/sovereignty')}
              aria-label="Security and recovery"
              title="Security and recovery"
              data-testid="home-sovereignty"
            >
              <Icon name="shield" size={17} />
            </button>
          </div>
        }
      />

      {skin && <WalletActions skin={skin} blocked={!ready || !wallet.frame?.activeEntity || Boolean(wallet.error)} />}
      <div className="desk-stat">
        <div className="card">
          <div className="k">{partial ? 'Partial balance' : 'Net'}</div>
          <div className="v num display" data-testid="desk-net">
            {formatUsd(position.net)}
          </div>
        </div>
        <div className="card">
          <div className="k">Secured on the network</div>
          <div className="v num" style={{ color: 'var(--reserve)' }}>
            {formatUsd(wallet.usd.onchain + wallet.usd.reserve + wallet.usd.secured)}
          </div>
        </div>
        <div className="card">
          <div className="k">At risk</div>
          <div className="v num" style={{ color: 'var(--risk)' }}>
            {formatUsd(wallet.usd.risk)}
          </div>
        </div>
        <div className="card">
          <div className="k">Can send · can receive</div>
          <div className="v num" style={{ fontSize: 18 }}>
            {formatUsd(wallet.usd.sendCapacity)} · {formatUsd(wallet.usd.receiveCapacity)}
          </div>
        </div>
        <div className="card" data-testid="desk-revenue">
          <div className="k">Direct balances (MML) · Routing fees</div>
          <div className="v num" style={{ fontSize: 18 }}>
            {formatUsd(wallet.usd.mmlExposure)} · {formatUsd(wallet.usd.feesEarned)}
          </div>
        </div>
      </div>

      <div className="desk-stack">
        <div className="desk-stack">
          <PendingBatch wallet={wallet} />
          <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
            <table className="desk-table" data-testid="desk-table">
              <thead>
                <tr>
                  <th>Account · currency</th>
                  <th>Position</th>
                  <th>Secured</th>
                  <th>At risk</th>
                  <th>You owe</th>
                  <th>Send · receive</th>
                  <th style={{ whiteSpace: 'nowrap' }}>Credit out · in</th>
                  <th className="bar-cell">−send ‖ receive+</th>
                </tr>
              </thead>
              <tbody>
                {lanes.map(({ account, token }) => {
                  const d = token.derived;
                  const { outCollateral: secured, outPeerCredit: risk, inOwnCredit: owed } = d;
                  const limit = (value: bigint) => formatLimit(value, getTokenMeta(token.tokenId).decimals);
                  return (
                    <tr
                      key={`${account.counterpartyId}-${token.tokenId}`}
                      onClick={() => navigate(`/accounts/${account.counterpartyId}`)}
                    >
                      <td>
                        {/* Its click reaches the row, so the keyboard opens what the pointer opens. */}
                        <button type="button">{account.label}</button>
                        {account.isHub ? (
                          <span className="chip hub"> hub</span>
                        ) : null}
                        {account.disputed ? (
                          <span className="badge st-dispute" style={{ marginLeft: 6 }}>
                            {account.dispute === 'closed' ? 'closed' : 'dispute'}
                          </span>
                        ) : null}
                        {account.settlement === 'awaiting_you' ? (
                          <span className="badge" style={{ marginLeft: 6 }}>
                            sign
                          </span>
                        ) : null}
                        <span className="faint"> · {getTokenMeta(token.tokenId).symbol}</span>
                        {proMode ? (
                          <span className="faint desk-frame" title="Frames both sides signed">
                            #{account.frameHeight.toLocaleString('en-US')}
                          </span>
                        ) : null}
                      </td>
                      <td className={`num${token.signed < 0n ? ' st-debt' : ''}`}>
                        {formatSigned(token.signed, getTokenMeta(token.tokenId).decimals)}
                      </td>
                      <td className="num" style={{ color: 'var(--coll)' }}>
                        {secured > 0n ? money(token.tokenId, secured) : '—'}
                      </td>
                      <td className="num" style={{ color: risk > 0n ? 'var(--risk)' : undefined }}>
                        {risk > 0n ? money(token.tokenId, risk) : '—'}
                      </td>
                      <td className="num" style={{ color: owed > 0n ? 'var(--debt)' : undefined }}>
                        {owed > 0n ? money(token.tokenId, owed) : '—'}
                      </td>
                      <td className="num faint">
                        {limit(account.disputed ? 0n : d.outCapacity)} · {limit(account.disputed ? 0n : d.inCapacity)}
                      </td>
                      <td className="num faint">
                        {account.dispute === 'closed' ? '—' : `${limit(d.peerCreditLimit)} · ${limit(d.ownCreditLimit)}`}
                      </td>
                      <td className="bar-cell">
                        {!account.disputed && <DeltaBar derived={d} tokenId={token.tokenId} />}
                      </td>
                    </tr>
                  );
                })}
                {lanes.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="note" style={{ textAlign: 'left' }}>
                      {wallet.loading ? <Loading rows={3} label="Loading accounts…" /> : 'No accounts yet. Open one from Home.'}
                    </td>
                  </tr>
                ) : null}
              </tbody>
              <tfoot>
                <tr>
                  <td>Reserve · Jurisdiction</td>
                  <td className="num">{formatUsd(wallet.usd.reserve + wallet.usd.onchain)}</td>
                  <td className="num" style={{ color: 'var(--coll)' }}>
                    {formatUsd(wallet.usd.secured)}
                  </td>
                  <td className="num" style={{ color: 'var(--risk)' }}>
                    {formatUsd(wallet.usd.risk)}
                  </td>
                  <td className="num" style={{ color: 'var(--debt)' }}>
                    {formatUsd(position.owed)}
                  </td>
                  <td className="num faint">
                    {formatUsd(wallet.usd.sendCapacity)} · {formatUsd(wallet.usd.receiveCapacity)}
                  </td>
                  <td />
                  <td className="bar-cell">
                    <Bar
                      segments={[
                        { usd: wallet.usd.onchain, kind: 'onchain' },
                        { usd: wallet.usd.reserve, kind: 'reserve' },
                        { usd: wallet.usd.secured, kind: 'coll' },
                        { usd: wallet.usd.risk, kind: 'risk' },
                      ]}
                      height={4}
                    />
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <div style={{ margin: '10px 0 0' }}>
            <Legend places />
          </div>
          <div className="desk-grid">
            <div className="card dtable">
              <h3 className="caps">Recent</h3>
              {movements.map(movement => (
                <ActivityRow key={movement.id} movement={movement} names={wallet.names} onClick={() => navigate('/activity', { state: { movementId: movement.id } })} />
              ))}
              {recent.error ? <p role="alert" className="note">{recent.error}</p> : null}
              {movements.length === 0 && !recent.error ? (recent.loading ? <Loading rows={3} label="Loading activity…" />
                : <p className="note" style={{ padding: '6px 0' }}>No activity yet.</p>) : null}
            </div>
            <div>
              {hub ? (
                <div className="card">
                  <Orderbook
                    book={book}
                    hubLabel={hub.label}
                    onPick={level => navigate(`/swap?hub=${hub.counterpartyId}&price=${level.priceTicks.toString()}`)}
                  />
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
