import { Icon } from '../Icons';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { nativeGasAsset } from '../../runtime/financial/move';
import { accountSafety, formatDuration } from '../../runtime/financial/sovereignty';
import { formatFee, formatUsd } from '../../runtime/format';
import { useChainRead } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import type { AccountView, WalletView } from '../../runtime/views';
import { accountPosition } from '../rcpan/position';
import { ValueBar } from '../value/VisualValue';
import { missingGas } from '../GasNotice';
import { Loading } from '../Loading';
import { Sheet } from '../Sheet';
import { usdOf } from '../../runtime/financial/prices';
import { CollateralRequest } from './CollateralRequest';
import { awaitedEnd, disputeProgress } from './dispute-progress';
import { DisputeControls } from './DisputeControls';
import { PAYOUT_RULE } from './payout-rule';
import '../../styles/accounts.css';
import { MoneyTerm } from '../MoneyTerm';
import { Identicon } from '../Identicon';

/** How often the time that is left is counted again. */
const TICK_MS = 15_000;

type Gas = Pick<JGasCheck, 'native' | 'needed' | 'sponsored' | 'awaitedEnds'> | null;

function AccountRow({ account, wallet, gas, now, onOpen, onCover }: {
  account: AccountView; wallet: WalletView; gas: Gas; now: number; onOpen: () => void; onCover: () => void;
}) {
  const commandReady = useApp(s => s.commandReady);
  const syncing = useApp(s => s.commandReadyReason === 'j-catchup');
  const safety = accountSafety(account);
  const running = disputeProgress(account, wallet, now, awaitedEnd(gas, account));
  // Only a hub names a fee and locks money when it is asked.
  const coverable = account.isHub && running === null && safety.riskUsd > 0;
  const coin = nativeGasAsset(wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId);
  const missing = gas ? missingGas(gas, 'batch') : null;
  // The button stays in every case: its panel shows the whole way, and a person sees that the way exists.
  const hurdle: ReactNode = running !== null ? null
    : !safety.canDisputeAlone ? `${account.label} has not signed the proof that a dispute needs yet. Wait for its answer.`
    : !commandReady ? (syncing ? 'You can start once this wallet has checked the network history.' : 'You can start once this wallet accepts commands again.')
    : missing !== null ? <>The network fee needs about {formatFee(missing, coin)} more in your address. <Link to="/assets">Get {coin.symbol}</Link></>
    : null;
  const figures = [
    { label: 'unsecured', term: 'unsecured' as const, usd: safety.riskUsd, tone: 'st-risk' },
    { label: 'collateralized', term: 'collateralized' as const, usd: safety.securedUsd, tone: 'st-settled' },
    { label: 'you owe', term: null, usd: safety.owedUsd, tone: 'st-debt' },
  ];
  return (
    <li className="stake-row" data-testid="dispute-account" data-counterparty-id={account.counterpartyId}>
      <div className="stake-who">
        <Identicon id={account.counterpartyId} />
        <div>
          <p className="stake-name">
            <Link to={`/accounts/${account.counterpartyId}`}>{account.label}</Link>
            {account.isHub ? <span className="chip hub">hub</span> : null}
            {wallet.jurisdiction ? <span className="faint">{wallet.jurisdiction}</span> : null}
          </p>
          {running ? <p className="note st-dispute" role="status">{running}</p> : (
            <p className="note">
              {safety.frameCosigned ? 'Signed by both' : 'Waiting for their signature'}
              {safety.canDisputeAlone ? ' · you can start alone' : ''}
              {` · they have ${formatDuration(safety.theirResponseSeconds)} to answer, you ${formatDuration(safety.ourResponseSeconds)}`}
            </p>
          )}
          {coverable ? (
            <p className="note" data-testid="dispute-cover-note">
              With collateral, {account.label} locks its own money for what it owes you, for a fee, and this Account stays open.
            </p>
          ) : null}
          {hurdle ? <p className="note issue" data-testid="dispute-hurdle">{hurdle}</p> : null}
        </div>
      </div>
      {figures.map(({ label, term, usd, tone }) => (
        <span key={label} className="stake-figure">
          <b className={`num${usd > 0 ? ` ${tone}` : ' faint'}`}>{formatUsd(usd)}</b>
          {term ? <MoneyTerm word={term} other={account} /> : label}
        </span>
      ))}
      {safety.disputePhase === 'closed' ? null : (
        <div className="stake-acts">
          {coverable ? (
            <button type="button" className="btn primary" onClick={onCover} data-testid="dispute-cover">Ask for collateral</button>
          ) : null}
          <button type="button" className="btn" onClick={onOpen} data-testid="dispute-open">
            <Icon name="shield" size={16} />
            {running ? 'Open the dispute' : 'Start a dispute'}
          </button>
        </div>
      )}
      <ValueBar position={accountPosition(account)} size="account" />
    </li>
  );
}

export function StartDisputeCard({ wallet, gas, now, onOpen, onCover }: {
  wallet: WalletView; gas: Gas; now: number; onOpen: (counterpartyId: string) => void; onCover: (counterpartyId: string) => void;
}) {
  const times = [...new Set(wallet.accounts.map(account => {
    const { theirResponseSeconds, ourResponseSeconds } = accountSafety(account);
    return `the other side has ${formatDuration(theirResponseSeconds)} to answer, and after ${formatDuration(theirResponseSeconds + ourResponseSeconds)} in all`;
  }))];
  const total = wallet.accountsPage?.totalItems ?? 0;
  return (
    <section className="card stake-card" data-testid="sovereignty-accounts">
      <h2>Protect your money or start a dispute</h2>
      <p className="note">
        A dispute closes an Account for good: your last signed state goes to the contract, {times.length === 1 ? times[0] : 'the other side has the time below to answer, and then'} the
        contract pays. {PAYOUT_RULE}
      </p>
      {wallet.accounts.length > 0 ? (
        <ul className="stake-list">
          {wallet.accounts.map(account => (
            <AccountRow key={account.counterpartyId} account={account} wallet={wallet} gas={gas} now={now} onOpen={() => onOpen(account.counterpartyId)}
              onCover={() => onCover(account.counterpartyId)} />
          ))}
        </ul>
      ) : wallet.loading ? <Loading size="page" rows={2} label="Loading your accounts…" /> : <p className="note">You have no accounts yet, so there is nothing to dispute.</p>}
      {total > wallet.accounts.length ? (
        <p className="note">These are the first {wallet.accounts.length} of {total} accounts. The others are in <Link to="/manage">Accounts</Link>.</p>
      ) : null}
    </section>
  );
}

/** The token for which the other side owes the most without collateral. */
const mostAtRisk = ({ tokens }: AccountView): number =>
  tokens.reduce((most, { tokenId, derived }) => {
    const usd = usdOf(tokenId, derived.outPeerCredit);
    return usd > most.usd ? { tokenId, usd } : most;
  }, { tokenId: tokens[0]?.tokenId ?? 0, usd: 0 }).tokenId;

/** The way out of every Account, on one card, because a person who needs it has no time to look for it. */
export function StartDispute({ wallet }: { wallet: WalletView }) {
  const gas = useChainRead<JGasCheck>('j-gas', wallet.entityId || null).data;
  const [opened, setOpened] = useState<{ id: string; what: 'dispute' | 'collateral' } | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const open = wallet.accounts.find(account => account.counterpartyId === opened?.id);
  const close = () => setOpened(null);
  return (
    <>
      <StartDisputeCard wallet={wallet} gas={gas} now={now}
        onOpen={id => setOpened({ id, what: 'dispute' })} onCover={id => setOpened({ id, what: 'collateral' })} />
      {open && opened?.what === 'collateral' ? (
        <Sheet title={`Collateral · ${open.label}`} onClose={close} testId="collateral-sheet">
          <CollateralRequest account={open} wallet={wallet} onClose={close} initialTokenId={mostAtRisk(open)} />
        </Sheet>
      ) : open ? (
        <Sheet title={`Dispute · ${open.label}`} onClose={close} testId="dispute-sheet">
          <DisputeControls account={open} wallet={wallet} onClose={close} />
        </Sheet>
      ) : null}
    </>
  );
}
