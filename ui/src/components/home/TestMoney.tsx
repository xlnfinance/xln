import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CreditLimitFullError } from '../../runtime/financial/credit-limit';
import { useApp } from '../../runtime/store';
import type { WalletView } from '../../runtime/views';
import { requireAdapter } from '../../runtime/adapter';
import { faucetHub, receiveTestMoney } from '../../runtime/financial/test-money';
import { withPerfWatchdog } from '../../runtime/perf-watchdog';
import { getTokenMeta } from '../../runtime/token-meta';
import { openFreshTestWallet } from '../../runtime/hosted';
import { OpenAccountSheet } from './OpenAccountSheet';

export const formatFaucetError = (raw: string): string =>
  raw.startsWith('ACCOUNT_FROZEN:')
    ? 'This hub account is frozen by an active dispute.'
    : `${raw} Check your balance before trying again.`;

export const shouldOfferFreshTestWallet = (disputedHub: boolean, isTestWallet: boolean): boolean =>
  disputedHub && isTestWallet;

/** Test-credit consent stays beside the action; success requires committed funds. */
export function TestMoney({ wallet }: { wallet: WalletView }) {
  const commandReady = useApp(state => state.commandReady);
  const opening = useApp(state => state.openingFirstHub.includes(wallet.entityId));
  const activeVaultId = useApp(state => state.activeVaultId);
  const isTestWallet = useApp(state => state.vaults.some(v => v.id === state.activeVaultId && v.kind === 'test'));
  const { symbol } = getTokenMeta(1);
  const hub = faucetHub(wallet.accounts);
  const unconfirmed = !hub && wallet.accounts.some(account => account.isHub && !account.disputed);
  const disputedHub = !hub && !unconfirmed && wallet.accounts.some(account => account.isHub && account.disputed);
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [limitAccountId, setLimitAccountId] = useState('');
  const navigate = useNavigate();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const receive = async () => {
    if (busy || !hub || !requireAdapter().commandReady) return;
    setBusy(true);
    setError('');
    setLimitAccountId('');
    setDone(false);
    try {
      await withPerfWatchdog('faucet', () => receiveTestMoney(wallet, setStage));
      setDone(true);
      setStage('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      if (failure instanceof CreditLimitFullError) setLimitAccountId(failure.accountId);
      setStage('');
    } finally {
      setBusy(false);
    }
  };
  const spinUpFreshTestWallet = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    setStage('Creating fresh wallet…');
    try {
      await openFreshTestWallet({
        ...(activeVaultId ? { replaceVaultId: activeVaultId } : {}),
        onStep: setStage,
      });
      setStage('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setStage('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="test-money" aria-label="Test money faucet">
      <div className="test-money-intro">
        <span className="test-money-label">Testnet faucet</span>
        <span className="note">No real value</span>
      </div>
      {shouldOfferFreshTestWallet(disputedHub, isTestWallet) ? (
        <button
          type="button"
          className="btn primary sm"
          disabled={busy}
          onClick={() => void spinUpFreshTestWallet()}
          data-testid="test-money-fresh-wallet"
        >
          {busy ? stage || 'Creating…' : 'Create a new test wallet'}
        </button>
      ) : (
        <button
          type="button"
          className="btn primary sm"
          disabled={busy || !hub || !commandReady}
          onClick={() => void receive()}
          data-testid="home-faucet"
          aria-label={`Get 100 test ${symbol}`}
        >
          {busy ? stage || 'Checking account…' : `Get 100 test ${symbol}`}
        </button>
      )}
      {hub && (
        <details className="disclosure">
          <summary>Faucet details</summary>
          <p className="note">
            Each click sends 100 {symbol} of test money from {hub.label}. It arrives on the credit limit you extend to{' '}
            {hub.label} and never changes that limit.
          </p>
        </details>
      )}
      {done && (
        <span role="status" data-testid="test-money-status">
          100 {symbol} received
        </span>
      )}
      {!hub && (
        <p role="status">
          {disputedHub
            ? wallet.accounts.some(account => account.isHub && account.disputed && account.dispute !== 'closed')
              ? 'Your hub account is frozen by a dispute. Start a fresh throwaway wallet or connect another hub below.'
              : 'Your hub account is closed after a dispute. Start a fresh throwaway wallet or connect another hub below.'
            : opening
              ? 'Connecting your hub account…'
              : unconfirmed
                ? 'Waiting for hub confirmation.'
                : 'No hub account yet. Choose a hub to receive test money.'}
          {!disputedHub && (!opening || unconfirmed) && (
            <>
              {' '}
              <button type="button" className="btn sm" onClick={() => setChoosing(true)} data-testid="test-money-choose-hub">
                {unconfirmed ? 'Choose another hub' : 'Choose a hub'}
              </button>
            </>
          )}
        </p>
      )}
      {choosing && <OpenAccountSheet wallet={wallet} onClose={() => setChoosing(false)} />}
      {error && limitAccountId && (
        <p role="alert" data-testid="test-money-limit-full">
          {error}{' '}
          <button type="button" className="btn sm" onClick={() => navigate(`/accounts/${limitAccountId}`)} data-testid="test-money-raise-limit">
            Raise limit
          </button>
        </p>
      )}
      {error && !limitAccountId && <p role="alert">{formatFaucetError(error)}</p>}
    </section>
  );
}
