import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ReceiveCapacity } from '../ReceiveCapacity';
import { parseAmount } from '../../runtime/format';
import { CreditLimitFullError } from '../../runtime/financial/credit-limit';
import { useApp } from '../../runtime/store';
import type { WalletView } from '../../runtime/views';
import { lockEmbeddedRuntime, requireAdapter } from '../../runtime/adapter';
import { faucetHub, needsFaucetCredit, receiveTestMoney } from '../../runtime/financial/test-money';
import { withPerfWatchdog } from '../../runtime/perf-watchdog';
import { getTokenMeta } from '../../runtime/token-meta';
import { walletMoney } from '../../runtime/money-asset';
import { asTokenId } from '@xln/core/protocol/units';
import { OpenAccountSheet } from './OpenAccountSheet';

export const formatFaucetError = (raw: string): string =>
  raw.startsWith('ACCOUNT_FROZEN:')
    ? 'This hub account is frozen by an active dispute.'
    : raw === 'TIMEOUT: confirmed test payment'
      ? 'The test money did not reach this device. If this wallet was used on another device since, this one is behind: load the newer state in Settings. Otherwise check your balance before you try again.'
      : `${raw} Check your balance before trying again.`;

export const shouldOfferFreshTestWallet = (disputedHub: boolean, isTestWallet: boolean): boolean =>
  disputedHub && isTestWallet;

/** Test-credit consent stays beside the action; success requires committed funds. */
export function TestMoney({
  wallet,
  firstLoginPulse = false,
  buttonTestId = 'home-faucet',
}: {
  wallet: WalletView;
  firstLoginPulse?: boolean;
  buttonTestId?: string;
}) {
  const commandReady = useApp(state => state.commandReady);
  const opening = useApp(state => state.openingFirstHub.includes(wallet.entityId));
  const isTestWallet = useApp(state => state.vaults.some(v => v.id === state.activeVaultId && v.kind === 'test'));
  const catalog = useApp(state => state.tokenCatalog);
  const money = walletMoney(wallet);
  const tokenId = money?.tokenId ?? asTokenId(0);
  const { symbol, decimals, verified } = getTokenMeta(tokenId, catalog);
  const amount = parseAmount('100', decimals);
  const hub = faucetHub(wallet.accounts);
  const unconfirmed = !hub && wallet.accounts.some(account => account.isHub && !account.disputed);
  const disputedHub = !hub && !unconfirmed && wallet.accounts.some(account => account.isHub && account.disputed);
  // Only the network tells who the other side is, so an offline wallet does not know its own hub.
  const unknownHub = !hub && wallet.accounts.some(account => !account.disputed && !wallet.names.has(account.counterpartyId));
  const chooseFirstHub = !hub && !disputedHub && !opening && !unconfirmed && !unknownHub;
  const [stage, setStage] = useState('');
  const [error, setError] = useState('');
  const [limitFull, setLimitFull] = useState(false);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const inbound = hub?.tokens.find(t => t.tokenId === tokenId)?.derived.inCapacity ?? 0n;
  const needsCredit = hub && verified && !busy && !opening && needsFaucetCredit(hub.doc, inbound, amount);
  const waiting = hub && inbound < amount && !needsCredit;
  const receive = async (creditSubmitted = false) => {
    if (busy || !hub || !requireAdapter().commandReady) return;
    setBusy(true);
    setError('');
    setLimitFull(false);
    setDone(false);
    try {
      await withPerfWatchdog('faucet', () => receiveTestMoney(wallet, setStage, creditSubmitted));
      setDone(true);
      setStage('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setLimitFull(failure instanceof CreditLimitFullError);
      setStage('');
    } finally {
      setBusy(false);
    }
  };
  const navigate = useNavigate();
  const toast = useApp(state => state.toast);
  /** The entrance asks how to set up the new wallet. This one closes and stays among the saved wallets. */
  const setUpFreshTestWallet = () => {
    navigate('/', { replace: true, state: { newTestWallet: true } });
    void lockEmbeddedRuntime().catch(failure => toast(failure instanceof Error ? failure.message : String(failure), 'danger'));
  };
  return (
    <section className="test-money" aria-label="Test money faucet">
      {shouldOfferFreshTestWallet(disputedHub, isTestWallet) ? (
        <button
          type="button"
          className="btn primary sm"
          disabled={busy}
          onClick={setUpFreshTestWallet}
          data-testid="test-money-fresh-wallet"
        >
          Create a new test wallet
        </button>
      ) : chooseFirstHub ? (
        <button type="button" className="btn sm test-money-action" onClick={() => setChoosing(true)} data-testid="test-money-choose-hub">
          {money ? 'Choose a hub for test money' : 'Choose a hub'}
        </button>
      ) : money === null ? null // "Add money" says why there is none, where a person looks for it.
      : needsCredit && hub ? (
        <ReceiveCapacity
          account={hub.doc.state}
          ownerEntityId={wallet.entityId}
          signerId={wallet.signerId}
          counterpartyEntityId={hub.counterpartyId}
          accountLabel={hub.label}
          jurisdiction={wallet.jurisdiction}
          tokenId={tokenId}
          requiredAmount={amount}
          onCreditReady={() => receive(true)}
        />
      ) : (
        <button
          type="button"
          className={`btn sm test-money-action${firstLoginPulse && !busy && !done && hub && commandReady && verified && !waiting ? ' faucet-pulse' : ''}`}
          disabled={busy || !hub || !commandReady || !verified || Boolean(waiting)}
          onClick={() => void receive()}
          data-testid={buttonTestId}
        >
          {busy ? stage || 'Checking account…' : !verified ? 'Checking asset…' : waiting ? 'Connecting…' : 'Get $100 faucet'}
        </button>
      )}
      {done && (
        <span role="status" data-testid="test-money-status">
          100 {symbol} received
        </span>
      )}
      {!hub && !chooseFirstHub && (
        <p role="status">
          {disputedHub
            ? wallet.accounts.some(account => account.isHub && account.disputed && account.dispute !== 'closed')
              ? 'Your hub account is frozen by a dispute. Create a new test wallet or connect another hub below.'
              : 'Your hub account is closed after a dispute. Create a new test wallet or connect another hub below.'
            : opening
              ? 'Connecting your hub account…'
              : unconfirmed
                ? 'Waiting for hub confirmation.'
                : 'Not connected to your hub yet. Your account and its balance are on this device.'}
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
      {error && <p role="alert" data-testid={limitFull ? 'test-money-limit-full' : undefined}>
        {limitFull ? error : formatFaucetError(error)}
      </p>}
    </section>
  );
}
