import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { TokenRow } from '../components/home/Balances';
import { WalletScale } from '../components/home/WalletScale';
import { BalanceDetails } from '../components/home/BalanceDetails';
import { BalancePanel } from '../components/home/BalancePanel';
import { HomeAside } from '../components/home/HomeAside';
import { TestMoney } from '../components/home/TestMoney';
import { CreditLimitNotice } from '../components/home/CreditLimitNotice';
import { OpenAccountSheet } from '../components/home/OpenAccountSheet';
import { EntitySwitcher } from '../components/EntitySwitcher';
import { Icon } from '../components/Icons';
import { PendingBatch } from '../components/PendingBatch';
import { Sheet } from '../components/Sheet';
import { getTokenMeta } from '../runtime/token-meta';
import { CreditDetails } from '../components/home/CreditDetails';
import { useApp } from '../runtime/store';
import { offersTestMoney } from '../runtime/financial/test-money';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { useWallet } from '../runtime/views';
import { USER_ACTIVITY_TYPES, useMovements } from '../runtime/financial/movements';
import { ActivityHead, ActivityRow } from '../components/history/ActivityRow';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { ShellSwitcher } from '../components/ShellSwitcher';

export function Home() {
  const entityId = useApp(s => s.activeEntityId);
  const proMode = useApp(s => s.proMode);
  const setProMode = useApp(s => s.setProMode);
  const wallet = useWallet(entityId);
  const lending = walletLendingBalance(wallet);
  const testMoney = offersTestMoney(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId);
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(() => new Set());
  const [showZero, setShowZero] = useState(false);
  const [opening, setOpening] = useState(false);
  const [addingMoney, setAddingMoney] = useState(false);
  const [selectedToken, setSelectedToken] = useState(0);
  const accountIds = useMemo(() => wallet.accounts.map(account => account.counterpartyId), [wallet.accounts]);
  const recent = useMovements(entityId, USER_ACTIVITY_TYPES, 80, accountIds);
  const movements = recent.movements.filter(movement => !movement.technical).slice(0, 6);
  const totals = wallet.totals.filter(total => showZero || total.active);
  const emptyCount = wallet.totals.filter(total => !total.active).length;
  const balanceTokens = wallet.totals.filter(total => total.active || total.tokenId === 1);
  const balanceToken = balanceTokens.find(total => total.tokenId === selectedToken);

  return (
    <WalletScale>
      <CreditLimitNotice wallet={wallet} />
      <TermChangeNotice accounts={wallet.accounts} />
      <header className="page-head">
        <div>
          <span className="crumb static">Wallet{wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''}</span>
          <EntitySwitcher name={wallet.name} status={null} />
        </div>
        <div className="page-actions">
          {proMode && (
            <span className="home-shell-switch-compact">
              <ShellSwitcher current="react" compact />
            </span>
          )}
          <div className="pro-toggle" role="group" aria-label="Wallet mode" data-testid="pro-mode-toggle">
            <button
              type="button"
              className={!proMode ? 'active' : ''}
              aria-pressed={!proMode}
              data-testid="mode-simple"
              onClick={() => setProMode(false)}
            >
              Simple
            </button>
            <button
              type="button"
              className={proMode ? 'active' : ''}
              aria-pressed={proMode}
              data-testid="mode-pro"
              onClick={() => setProMode(true)}
            >
              Pro
            </button>
          </div>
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
        <span hidden data-testid="home-entity-id">
          {wallet.entityId}
        </span>
      </header>
      <div className="dash">
        <div className="dash-main">
          {testMoney ? <TestMoney key={wallet.entityId} wallet={wallet} /> : null}
          <BalancePanel
            wallet={wallet}
            lending={lending}
            token={balanceToken}
            onAddMoney={() => setAddingMoney(true)}
            assetSelector={
              <select
                className="wallet-asset-select"
                aria-label="Balance asset"
                data-testid="home-balance-asset"
                value={balanceToken?.tokenId ?? 0}
                onChange={event => setSelectedToken(Number(event.target.value))}
              >
                <option value={0}>All assets · USD estimate</option>
                {balanceTokens.map(token => (
                  <option key={token.tokenId} value={token.tokenId}>
                    {getTokenMeta(token.tokenId).symbol}
                  </option>
                ))}
              </select>
            }
          />
          {proMode ? (
            <div className="pro-flow-strip" aria-label="Pro flows" data-testid="home-pro-flows">
              <button type="button" className="pro-flow-chip" onClick={() => navigate('/lend')}>
                <Icon name="bank" size={14} /> Lending &amp; Savings
              </button>
              <button type="button" className="pro-flow-chip" onClick={() => navigate('/swap?mode=cross')}>
                <Icon name="swap" size={14} /> Cross-Jurisdiction Swap
              </button>
              <button type="button" className="pro-flow-chip" onClick={() => navigate('/sovereignty')}>
                <Icon name="shield" size={14} /> Watchtower &amp; Disputes
              </button>
              <button type="button" className="pro-flow-chip" onClick={() => navigate('/desk')}>
                <Icon name="activity" size={14} /> Trading Desk
              </button>
              <button type="button" className="pro-flow-chip" onClick={() => navigate('/inspector')} data-testid="pro-flow-inspector">
                <Icon name="accounts" size={14} /> Graph &amp; DB Inspector
              </button>
            </div>
          ) : null}
          <PendingBatch wallet={wallet} compact />
          {proMode ? <BalanceDetails wallet={wallet} token={balanceToken} lending={lending} /> : null}
          {proMode ? <CreditDetails wallet={wallet} tokenId={balanceToken?.tokenId} /> : null}
          <div className="wallet-sections">
            <section aria-label="Assets">
              <div className="sect">
                <h3>Assets</h3>
              </div>
              {totals.map((total, index) => (
                <TokenRow
                  key={total.tokenId}
                  lending={lending.get(total.tokenId) ?? 0n}
                  total={total}
                  wallet={wallet}
                  first={index === 0}
                  open={!collapsed.has(total.tokenId)}
                  onToggle={() =>
                    setCollapsed(previous => {
                      const next = new Set(previous);
                      if (next.has(total.tokenId)) next.delete(total.tokenId);
                      else next.add(total.tokenId);
                      return next;
                    })
                  }
                  onAccount={id => navigate(`/accounts/${id}`)}
                />
              ))}
              {totals.length === 0 && !wallet.loading && !wallet.error && (
                <p className="note wallet-empty">{testMoney ? 'No funds yet. Get test money above to make your first payment.' : 'No funds yet. Deposit from your jurisdiction or receive a payment.'}</p>
              )}
              {emptyCount > 0 && (
                <button
                  type="button"
                  className="more wallet-show-assets"
                  aria-expanded={showZero}
                  data-testid="home-show-zero"
                  onClick={() => setShowZero(value => !value)}
                >
                  {showZero
                    ? 'Hide zero balances'
                    : `Show ${emptyCount} ${emptyCount === 1 ? 'asset' : 'assets'} with zero balance`}
                </button>
              )}
            </section>
            <section aria-label="Recent activity">
              <div className="sect">
                <h3>Recent activity</h3>
                <button type="button" className="more" onClick={() => navigate('/activity')}>
                  View all
                </button>
              </div>
              <div className="dtable">
                {movements.length > 0 ? <ActivityHead /> : null}
                {recent.loading && (
                  <p className="note" role="status">
                    Loading recent activity…
                  </p>
                )}
                {movements.map((movement, index) => (
                  <ActivityRow
                    key={movement.id}
                    movement={movement}
                    names={wallet.names}
                    first={index === 0}
                    onClick={() => navigate('/activity', { state: { movementId: movement.id } })}
                  />
                ))}
                {movements.length === 0 &&
                  !recent.loading &&
                  !recent.error &&
                  (recent.nextBeforeHeight !== null ? (
                    <button type="button" className="more" onClick={() => navigate('/activity')}>
                      Open full payment history
                    </button>
                  ) : recent.partial ? (
                    <p className="note wallet-empty">Earlier activity is unavailable on this device.</p>
                  ) : (
                    <p className="note wallet-empty">Your payments and swaps will appear here.</p>
                  ))}
              </div>
              {recent.error && (
                <p role="alert" className="note">
                  Activity unavailable: {recent.error}
                </p>
              )}
            </section>
          </div>
        </div>
        <HomeAside wallet={wallet} token={balanceToken} onConnect={() => setOpening(true)} />
      </div>
      {opening && <OpenAccountSheet wallet={wallet} onClose={() => setOpening(false)} />}
      {addingMoney && (
        <Sheet title="Add money" onClose={() => setAddingMoney(false)}>
          <div className="stack">
            {testMoney ? <button
              type="button"
              className="btn"
              data-testid="add-money-hub"
              onClick={() => {
                setAddingMoney(false);
                document.querySelector<HTMLElement>('[data-testid=home-faucet]')?.focus();
              }}
            >
              Get test USDC
            </button> : null}
            <button type="button" className="btn" data-testid="add-money-request" onClick={() => navigate('/receive')}>
              Receive a payment
            </button>
            <button type="button" className="btn" data-testid="add-money-onchain" onClick={() => navigate('/assets')}>
              Deposit from jurisdiction
            </button>
          </div>
        </Sheet>
      )}
    </WalletScale>
  );
}
