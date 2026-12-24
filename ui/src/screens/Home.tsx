import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AccountHoldings } from '../components/home/AccountHoldings';
import { GasRow, TokenRow } from '../components/home/Balances';
import { WalletScale } from '../components/home/WalletScale';
import { BalanceDetails } from '../components/home/BalanceDetails';
import { BalancePanel } from '../components/home/BalancePanel';
import { ConnectedAccounts, HomeAside } from '../components/home/HomeAside';
import { TestMoney } from '../components/home/TestMoney';
import { CreditLimitNotice } from '../components/home/CreditLimitNotice';
import { OpenAccountSheet } from '../components/home/OpenAccountSheet';
import { EntitySwitcher } from '../components/EntitySwitcher';
import { Icon } from '../components/Icons';
import { CoinMark } from '../components/Marks';
import { PendingBatch } from '../components/PendingBatch';
import { Picker } from '../components/Picker';
import { tokenChoices } from '../components/choices';
import { Sheet } from '../components/Sheet';
import { CreditDetails } from '../components/home/CreditDetails';
import { useApp } from '../runtime/store';
import { offersTestMoney } from '../runtime/financial/test-money';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { useWallet } from '../runtime/views';
import { LedgerJournal } from '../Ledger';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { BankRequestsNotice } from '../components/BankRequests';
import { UnansweredNotice } from '../components/UnansweredNotice';
import { knownTokenIds } from '../runtime/token-meta';

export function Home() {
  const entityId = useApp(s => s.activeEntityId);
  const proMode = useApp(s => s.proMode);
  const setProMode = useApp(s => s.setProMode);
  const wallet = useWallet(entityId);
  const lending = walletLendingBalance(wallet);
  const testMoney = offersTestMoney(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId);
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [showZero, setShowZero] = useState(false);
  const [opening, setOpening] = useState(false);
  const [addingMoney, setAddingMoney] = useState(false);
  const [selectedToken, setSelectedToken] = useState(0);
  const totals = wallet.totals.filter(total => showZero || total.active);
  const emptyCount = wallet.totals.filter(total => !total.active).length;
  const balanceTokens = wallet.totals.filter(total => total.active || total.tokenId === knownTokenIds()[0]);
  const balanceToken = balanceTokens.find(total => total.tokenId === selectedToken);
  const head = (
    <div className="sect">
      <h3>{proMode ? 'Accounts' : 'Assets'}</h3>
      <button type="button" className="more" onClick={() => navigate('/assets')}>Open assets</button>
    </div>
  );
  const funding = testMoney && <TestMoney key={`funding-${wallet.entityId}`} wallet={wallet} />;
  const zeroSwitch = (
    <>
      {!testMoney && totals.length === 0 && !wallet.loading && !wallet.error && (
        <p className="note wallet-empty">No money yet. Add money or receive a payment.</p>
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
    </>
  );

  return (
    <WalletScale>
      <CreditLimitNotice wallet={wallet} />
      <TermChangeNotice accounts={wallet.accounts} />
      <BankRequestsNotice wallet={wallet} />
      <UnansweredNotice accounts={wallet.accounts} />
      <header className="page-head">
        <EntitySwitcher name={wallet.name} status={null} />
        <div className="page-actions">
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
      <div className="ledger-money-grid">
        <div className="stack">
          {/* Money that waits for the network, or that the network refused, is read together with the balance. */}
          <PendingBatch wallet={wallet} />
          <BalancePanel
            wallet={wallet}
            lending={lending}
            token={balanceToken}
            onAddMoney={() => setAddingMoney(true)}
            assetSelector={
              <Picker
                compact
                label="Balance asset"
                testId="home-balance-asset"
                chip={balanceToken ? undefined : '≈ USD'}
                choices={[
                  { id: 0, mark: <CoinMark symbol="$" size={28} />, name: 'All assets', note: 'USD estimate' },
                  ...tokenChoices(balanceTokens.map(token => token.tokenId)),
                ]}
                value={balanceToken?.tokenId ?? 0}
                onChange={setSelectedToken}
              />
            }
          />
        </div>
        {proMode ? <BalanceDetails wallet={wallet} token={balanceToken} totals={totals} lending={lending} /> : <div className="wallet-holdings">
          <section className="ledger-positions" aria-label="Assets">
            {head}
            {funding}
            {totals.map(total => (
              <TokenRow
                key={total.tokenId}
                lending={lending.get(total.tokenId) ?? 0n}
                total={total}
                wallet={wallet}
                open={expanded.has(total.tokenId)}
                onToggle={() => setExpanded(previous => {
                  const next = new Set(previous);
                  if (!next.delete(total.tokenId)) next.add(total.tokenId);
                  return next;
                })}
                onAccount={id => navigate(`/accounts/${id}`)}
              />
            ))}
            <GasRow />
            {zeroSwitch}
          </section>
          <ConnectedAccounts wallet={wallet} onConnect={() => setOpening(true)} />
        </div>}
      </div>
      {proMode ? (
        <section className="holdings-list" aria-label="Accounts and balances">
          {head}
          {funding}
          <AccountHoldings wallet={wallet} showZero={showZero} onConnect={() => setOpening(true)} />
          {zeroSwitch}
        </section>
      ) : null}
      {proMode ? (
        <div className="pro-flow-strip" aria-label="Shortcuts" data-testid="home-pro-flows">
          <button type="button" className="pro-flow-chip" onClick={() => navigate('/lend')}>
            <Icon name="bank" size={14} /> Lending
          </button>
          <button type="button" className="pro-flow-chip" onClick={() => navigate('/swap?mode=cross')}>
            <Icon name="swap" size={14} /> Swap across networks
          </button>
          <button type="button" className="pro-flow-chip" onClick={() => navigate('/sovereignty')}>
            <Icon name="shield" size={14} /> Security and recovery
          </button>
          <button type="button" className="pro-flow-chip" onClick={() => navigate('/desk')}>
            <Icon name="activity" size={14} /> Desk
          </button>
          <button type="button" className="pro-flow-chip" onClick={() => navigate('/inspector')} data-testid="pro-flow-inspector">
            <Icon name="accounts" size={14} /> Inspector
          </button>
        </div>
      ) : null}
      {proMode ? <CreditDetails wallet={wallet} tokenId={balanceToken?.tokenId} /> : null}
      <LedgerJournal key={`journal-${wallet.entityId}`} wallet={wallet} />
      <HomeAside wallet={wallet} />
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
              Deposit from your own address
            </button>
          </div>
        </Sheet>
      )}
    </WalletScale>
  );
}
