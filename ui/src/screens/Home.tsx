import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BalanceCard } from '../components/home/BalanceCard';
import { BatchStrip } from '../components/home/BatchStrip';
import { Holdings } from '../components/home/Holdings';
import { RecoveryCoverageCard } from '../components/home/RecoveryCoverageCard';
import { TestMoney } from '../components/home/TestMoney';
import { CreditLimitNotice } from '../components/home/CreditLimitNotice';
import { OpenAccountSheet } from '../components/home/OpenAccountSheet';
import { useWalletSkin } from '../components/home/useWalletSkin';
import { WalletActions } from '../components/home/WalletActions';
import { visibleNet } from '../components/home/money';
import { Icon } from '../components/Icons';
import { CoinMark } from '../components/Marks';
import { Picker } from '../components/Picker';
import { tokenChoices } from '../components/choices';
import { KineticNumber } from '../components/KineticNumber';
import { Loading } from '../components/Loading';
import { Sheet } from '../components/Sheet';
import { formatAmount, formatUsd } from '../runtime/format';
import { getTokenMeta, knownTokenIds } from '../runtime/token-meta';
import { useApp } from '../runtime/store';
import { hasOpenDispute } from '../runtime/financial/manage-accounts';
import { claimsUsd } from '../runtime/financial/prices';
import { offersTestMoney } from '../runtime/financial/test-money';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { usePartialBalance, useWallet } from '../runtime/views';
import { useServedEntities } from '../runtime/entities';
import { useSwitchEntity } from '../runtime/open-forms';
import { LedgerJournal } from '../Ledger';
import { TermChangeNotice } from '../components/TermChangeNotice';
import { BankRequestsNotice } from '../components/BankRequests';
import { UnansweredNotice } from '../components/UnansweredNotice';
import { walletMoney } from '../runtime/money-asset';
import { useI18n } from '../i18n/useI18n';

export function Home() {
  const { t } = useI18n();
  const entityId = useApp(s => s.activeEntityId);
  const proMode = useApp(s => s.proMode);
  const setProMode = useApp(s => s.setProMode);
  const places = useApp(s => s.places);
  const commandReady = useApp(s => s.commandReady);
  const skin = useWalletSkin();
  const wallet = useWallet(entityId);
  const servedEntities = useServedEntities(true);
  const switchEntity = useSwitchEntity();
  const otherJurisdictions = (() => {
    const seen = new Set<string>();
    const current = (wallet.jurisdiction || '').toLowerCase();
    return servedEntities.filter(entry => {
      const name = entry.jurisdiction.trim();
      const key = name.toLowerCase();
      if (!name || key === current || entry.entityId === entityId || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  })();
  const lending = walletLendingBalance(wallet);
  const testMoney = offersTestMoney(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId);
  const money = walletMoney(wallet);
  const navigate = useNavigate();
  const [showZero, setShowZero] = useState(false);
  const [opening, setOpening] = useState(false);
  const [addingMoney, setAddingMoney] = useState(false);
  const [selectedToken, setSelectedToken] = useState(0);
  const totals = wallet.totals.filter(total => showZero || total.active);
  const emptyCount = wallet.totals.filter(total => !total.active).length;
  const balanceTokens = wallet.totals.filter(total => total.active || total.tokenId === knownTokenIds()[0]);
  const token = balanceTokens.find(total => total.tokenId === selectedToken);
  const meta = token ? getTokenMeta(token.tokenId) : null;
  const partial = usePartialBalance(wallet, places, token?.tokenId);
  const loaded = Boolean(wallet.frame?.activeEntity && !wallet.error);
  const totalUsd = (places.onchain ? wallet.usd.onchain : 0) + (places.reserve ? wallet.usd.reserve : 0)
    + (places.accounts ? wallet.usd.receivable - wallet.usd.owed + claimsUsd(lending) : 0);
  const total = token && meta
    ? formatAmount(visibleNet(token, lending.get(token.tokenId) ?? 0n, places), meta.decimals, meta.decimals)
    : formatUsd(totalUsd);

  return (
    <div className="screen wallet-home fade-in">
      <header className="home-head">
        <section className="home-total" aria-label={t('home.yourBalance')}>
          <div className="home-total-name">
            {partial ? 'Partial balance, loaded data only' : places.onchain && places.reserve && places.accounts ? 'Total balance,' : 'Selected balances,'}
            <Picker
              className="words"
              face={token && meta ? meta.symbol : 'all tokens'}
              label={t('home.balanceAsset')}
              testId="home-balance-asset"
                choices={[
                { id: 0, mark: <CoinMark symbol="$" size={28} />, name: 'All tokens', note: 'USD estimate' },
                ...tokenChoices(balanceTokens.map(({ tokenId }) => tokenId)),
              ]}
              value={token?.tokenId ?? 0}
              onChange={setSelectedToken}
            />
          </div>
          {loaded ? (
            /* The exact committed amount; digits past the cent are dimmed, never rounded away. */
            <p><KineticNumber value={total} className="display num" dimAfterCents testId="home-total" />{meta ? <span className="sym">{meta.symbol}</span> : null}</p>
          ) : wallet.error ? <p className="note" role="status">{t('home.balanceUnavailable')}</p> : <Loading size="amount" label={t('home.loadingBalance')} />}
        </section>
        <div className="page-actions">
          <div className="pro-toggle" role="group" aria-label={t('home.walletMode')} data-testid="pro-mode-toggle">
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
            aria-label={t('nav.securityAndRecovery')}
            title={t('nav.securityAndRecovery')}
            data-testid="home-sovereignty"
          >
            <Icon name="shield" size={17} />
          </button>
        </div>
        <span hidden data-testid="home-entity-id">
          {wallet.entityId}
        </span>
      </header>
      <div className="home-actions">
        <WalletActions skin={skin} blocked={!commandReady || !loaded}>
          <button type="button" className="btn" onClick={() => setAddingMoney(true)} data-testid="home-add-money">
            <Icon name="plus" size={16} />Add money
          </button>
        </WalletActions>
        {testMoney ? <TestMoney key={`funding-${wallet.entityId}`} wallet={wallet} firstLoginPulse={loaded && totalUsd === 0 && wallet.accounts.every(account => account.frameHeight <= 1)} /> : null}
      </div>
      {otherJurisdictions.length > 0 ? (
        <div className="chips" aria-label="Switch Jurisdiction" data-testid="home-jurisdiction-chips" style={{ marginBottom: 12 }}>
          {otherJurisdictions.map(entry => (
            <button
              key={entry.entityId}
              type="button"
              className="chip"
              onClick={() => switchEntity(entry.entityId)}
              data-testid={`home-switch-jurisdiction-${entry.jurisdiction}`}
            >
              {entry.jurisdiction}
            </button>
          ))}
        </div>
      ) : null}
      <BatchStrip wallet={wallet} />
      <CreditLimitNotice wallet={wallet} />
      <TermChangeNotice accounts={wallet.accounts} />
      <BankRequestsNotice wallet={wallet} />
      <UnansweredNotice accounts={wallet.accounts} />
      {loaded ? <BalanceCard wallet={wallet} token={token} totals={totals} lending={lending} /> : null}
      {loaded ? <Holdings wallet={wallet} showZero={showZero} onOpenAccount={() => setOpening(true)} /> : null}
      {emptyCount > 0 && (
        <button
          type="button"
          className="more home-zero"
          aria-expanded={showZero}
          data-testid="home-show-zero"
          onClick={() => setShowZero(value => !value)}
        >
          {showZero
            ? 'Hide zero balances'
            : `Show ${emptyCount} ${emptyCount === 1 ? 'token' : 'tokens'} with zero balance`}
        </button>
      )}
      <LedgerJournal key={`journal-${wallet.entityId}`} wallet={wallet} />
      <RecoveryCoverageCard wallet={wallet} disputedCount={wallet.accounts.filter(hasOpenDispute).length} />
      {opening && <OpenAccountSheet wallet={wallet} onClose={() => setOpening(false)} />}
      {addingMoney && (
        <Sheet title="Add money" onClose={() => setAddingMoney(false)}>
          <div className="stack">
            {testMoney && money === null ? <p className="note" role="status">This Jurisdiction names no dollar asset, so it has no test money.</p> : null}
            {testMoney && money ? <button
              type="button"
              className="btn"
              data-testid="add-money-hub"
              onClick={() => {
                setAddingMoney(false);
                document.querySelector<HTMLElement>('[data-testid=home-faucet]')?.focus();
              }}
            >
              Get test {getTokenMeta(money.tokenId).symbol}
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
    </div>
  );
}
