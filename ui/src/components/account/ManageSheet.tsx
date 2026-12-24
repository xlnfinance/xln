import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import { confirmedCollateralTx, readCollateralQuote, type CollateralQuote } from '@xln/frontend/lib/components/Entity/account/collateral-quote';
import { getAdapter, requireAdapter } from '../../runtime/adapter';
import { LoadTestingPanel } from './load-testing/Panel';
import { loadTestAllowed } from './load-testing/runtime';
import { Icon } from '../Icons';
import { BankCreditAnswer } from '../BankAnswer';
import { ClausesPanel } from './ClausesPanel';
import { DisputeControls } from './DisputeControls';
import { useSubmission } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { formatExactMoney, formatMoney, parseAmount, amountInputText } from '../../runtime/format';
import { catalogForDepository, getTokenMeta, knownTokenIds } from '../../runtime/token-meta';
import type { AccountView, WalletView } from '../../runtime/views';
import {
  buildAddTokenTx,
  collateralFee,
  counterpartyFeePolicy,
  requestCreditFromHub,
} from '../../runtime/financial/manage';
export type ManageTab = 'collateral' | 'credit' | 'token' | 'clauses' | 'dispute' | 'load-testing';
export type AccountManagePreview = {
  tokenId: number;
  kind: 'extend-credit' | 'collateral' | 'request-credit';
  amount: bigint;
  netAmount?: bigint;
};

export function ManageSheet({
  account,
  wallet,
  onClose,
  initialTab,
  initialTokenId,
  onPreviewChange,
}: {
  account: AccountView;
  wallet: WalletView;
  onClose: () => void;
  initialTab?: ManageTab;
  initialTokenId?: number | undefined;
  onPreviewChange?: (preview: AccountManagePreview | null) => void;
}) {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const selectedTokenId = useApp(s => s.selectedTokenId);
  const [selectedTab, setTab] = useState<ManageTab>(
    initialTab ?? (account.dispute !== 'none' ? 'dispute' : 'collateral'),
  );
  const tab = account.dispute === 'closed' ? 'dispute' : selectedTab;
  const [tokenId, setTokenId] = useState<number>(initialTokenId ?? selectedTokenId);
  const [amountText, setAmountText] = useState('');
  const [creditText, setCreditText] = useState('');
  const [addTokenId, setAddTokenId] = useState<number | null>(null);
  const { busy: sending, submit } = useSubmission<'manage'>();
  const busy = sending !== null;

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  useEffect(() => {
    if (initialTokenId !== undefined) setTokenId(initialTokenId);
  }, [initialTokenId]);

  const external = useApp(s => s.externalWallet);
  const tokens = useApp(s => s.tokenCatalog);
  const { chainId, depositoryAddress } = account.doc.state.domain;
  const stack = getJurisdictionStackId(account.doc.state.domain);
  const catalog = catalogForDepository(external, tokens, depositoryAddress, chainId);
  const metaOf = (id: number) => getTokenMeta(id, catalog);
  const meta = metaOf(tokenId);
  const counterpartyId = account.counterpartyId;
  const laneTokenIds = new Set(account.tokens.map(token => token.tokenId));
  const addable = knownTokenIds(catalog).filter(id => !laneTokenIds.has(id));
  const policy = counterpartyFeePolicy(account.doc, account.isLeft, tokenId, Date.now());
  const amount = useMemo(() => {
    try {
      return amountText.trim() ? parseAmount(amountText, meta.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amountText, meta.decimals]);
  const creditAmount = useMemo(() => {
    try {
      return creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [creditText, meta.decimals]);
  const fee = policy && amount > 0n ? collateralFee(policy, amount) : 0n;
  const net = amount > fee ? amount - fee : 0n;

  useEffect(() => {
    if (!onPreviewChange) return;
    if (tab === 'collateral' && amount > 0n) {
      onPreviewChange({ tokenId, kind: 'collateral', amount, netAmount: net });
      return;
    }
    if (tab === 'credit' && creditAmount > 0n) {
      onPreviewChange({ tokenId, kind: 'request-credit', amount: creditAmount });
      return;
    }
    onPreviewChange(null);
  }, [tab, tokenId, amount, net, creditAmount, onPreviewChange]);
  useEffect(() => () => onPreviewChange?.(null), [onPreviewChange]);

  const [review, setReview] = useState<{ adapter: ReturnType<typeof requireAdapter>; quote: CollateralQuote } | null>(null);
  const revision = useRef(0);
  const tokenRow = account.tokens.find(token => token.tokenId === tokenId);
  const uncoveredPromise = tokenRow?.derived.outPeerCredit ?? 0n;
  const outCapacity = tokenRow?.derived.outCapacity ?? 0n;
  const pendingRequest = account.doc.state.requestedRebalance.get(tokenId) ?? 0n;
  const effectiveFee = review ? review.quote.fee : fee;
  const feeExceedsCapacity = amount > 0n && effectiveFee > outCapacity;
  const coverAmount =
    policy && uncoveredPromise > 0n && collateralFee(policy, uncoveredPromise) < uncoveredPromise
      ? uncoveredPromise
      : 0n;
  const excess = amount > uncoveredPromise ? amount - uncoveredPromise : 0n;

  const run = (label: string, work: () => Promise<void>): Promise<void> =>
    submit('manage', async () => {
      await work();
      toast(label);
      onClose();
    });
  const send = (txs: Parameters<typeof sendEntityTxs>[2]): Promise<unknown> => {
    if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
    return sendEntityTxs(wallet.entityId, wallet.signerId, txs);
  };

  useLayoutEffect(() => {
    setReview(null);
    return () => { revision.current++; };
  }, [tab, wallet.entityId, wallet.signerId, counterpartyId, stack, amountText, tokenId, meta.symbol,
      meta.decimals, meta.verified, account.doc.currentFrame.height, account.disputed, pendingRequest, outCapacity, commandReady]);

  const canQuote = !account.disputed && commandReady && meta.verified === true && Boolean(policy)
    && amount > 0n && net > 0n && pendingRequest === 0n && !feeExceedsCapacity;

  function reviewCollateral(approved: typeof review) {
    if (!canQuote || busy) return;
    void submit('manage', async () => {
      const session = revision.current;
      setReview(null);
      const adapter = requireAdapter();
      const { entityId, signerId } = wallet;
      if (!signerId || (approved && approved.adapter !== adapter)) throw new Error('Open this account again in the wallet that signs.');
      const fresh = await readCollateralQuote(adapter, {
        entityId, signerId, counterpartyId, stack, tokenId, symbol: meta.symbol, decimals: meta.decimals, amount,
      });
      const active = useApp.getState();
      const bound = catalogForDepository(active.externalWallet, active.tokenCatalog, depositoryAddress, chainId);
      const current = getTokenMeta(tokenId, bound);
      if (session !== revision.current || active.activeEntityId !== entityId || getAdapter() !== adapter ||
          !active.commandReady || current.verified !== true || current.decimals !== fresh.decimals || current.symbol !== fresh.symbol)
        throw new Error('Something changed meanwhile. Ask for the fee again.');
      if (fresh.fee > outCapacity || fresh.net <= 0n)
        throw new Error(`The fee is more than you can send through this account (${formatExactMoney(outCapacity, meta.decimals)} ${meta.symbol}).`);
      if (!approved) {
        setReview({ adapter, quote: fresh });
        return;
      }
      const tx = confirmedCollateralTx(approved.quote, fresh);
      await sendEntityTxs(entityId, signerId, [tx], { expectedAdapter: adapter });
      toast(`Collateral request sent to ${account.label}`);
      onClose();
    });
  }

  const proMode = useApp(s => s.proMode);
  const loadTestable = account.isHub && proMode && loadTestAllowed(account.doc);
  const tabs: Array<{ id: ManageTab; label: string }> = [
    { id: 'collateral', label: 'Collateral' },
    ...(account.isHub ? [{ id: 'credit' as const, label: 'Credit' }] : []),
    { id: 'token', label: 'Add token' },
    { id: 'clauses', label: 'Clauses' },
    { id: 'dispute', label: 'Dispute' },
    ...(loadTestable ? [{ id: 'load-testing' as const, label: 'Load testing' }] : []),
  ];

  return (
    <section
      role="dialog"
      aria-label={`Manage · ${account.label}`}
      className="card inspector-card fade-in"
      data-testid="account-inspector"
    >
      <div className="inspector-head">
        <h3 className="caps" style={{ margin: 0 }}>{`Manage · ${account.label}`}</h3>
        <button type="button" className="icon-btn" aria-label="Close" onClick={onClose} data-testid="sheet-close">
          <Icon name="close" size={15} />
        </button>
      </div>
      <div className="segc" style={{ marginBottom: 14, display: 'flex', flexWrap: 'wrap' }} role="tablist">
        {tabs.map(entry => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            disabled={busy || (account.disputed && entry.id !== 'dispute')}
            className={tab === entry.id ? 'active' : ''}
            onClick={() => setTab(entry.id)}
            data-testid={`manage-tab-${entry.id}`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'load-testing' && loadTestable ? (
        <LoadTestingPanel
          key={`${wallet.entityId}:${counterpartyId}`}
          entityId={wallet.entityId}
          signerId={wallet.signerId}
          summaries={wallet.summaries}
          hubId={counterpartyId}
        />
      ) : null}

      {tab === 'collateral' ? (
        <div className="fade-in">
          <div className="field">
            <div className="field-head">
              <span className="field-label">Token</span>
              <details className="ux-help">
                <summary>?</summary>
                <p className="note">Ask {account.label} to lock its own money for what it owes you. The fee comes out of the amount.</p>
              </details>
            </div>
            <div className="mode-grid">
              {account.tokens.map(token => (
                <button
                  key={token.tokenId}
                  type="button"
                  className={`mode-card${tokenId === token.tokenId ? ' active' : ''}`}
                  disabled={busy}
                  onClick={() => setTokenId(token.tokenId)}
                >
                  <span className="t">{metaOf(token.tokenId).symbol}</span>
                  <span className="s">{metaOf(token.tokenId).name}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <div className="field-head">
              <span className="field-label">Amount</span>
              {uncoveredPromise > 0n ? (
                <span className="num" style={{ color: 'var(--risk)' }}>
                  {formatMoney(uncoveredPromise, meta.decimals)} {meta.symbol} at risk
                </span>
              ) : null}
            </div>
            <div className="field-row">
              <input
                className="input big"
                placeholder="0.00"
                inputMode="decimal"
                value={amountText}
                onChange={event => setAmountText(event.target.value)}
                disabled={busy}
                data-testid="collateral-amount"
              />
              <span className="muted">{meta.symbol}</span>
              {coverAmount > 0n ? (
                <button
                  type="button"
                  className="btn quiet sm"
                  onClick={() => setAmountText(amountInputText(coverAmount, meta.decimals))}
                  disabled={busy}
                  data-testid="collateral-cover-promise"
                >
                  Cover all of it
                </button>
              ) : null}
            </div>
          </div>
          {review ? (
            <div className="card tight" data-testid="collateral-authorization-breakdown">
              <strong>{account.label} · {review.quote.symbol}</strong>
              <p className="note" style={{ overflowWrap: 'anywhere' }}>Fee terms {review.quote.policyVersion} · network {review.quote.stack}</p>
              <div className="kv"><span>Amount</span><b>{formatExactMoney(review.quote.amount, asTokenDecimals(review.quote.decimals))}</b></div>
              <div className="kv"><span>Fee, paid now</span><b data-testid="collateral-fee">{formatExactMoney(review.quote.fee, asTokenDecimals(review.quote.decimals))}</b></div>
              <div className="kv"><span>Collateral you get</span><b data-testid="collateral-net">{formatExactMoney(review.quote.net, asTokenDecimals(review.quote.decimals))}</b></div>
              <p className="note">The hub takes the fee as soon as both of you signed the request. The collateral arrives when the network confirms the deposit.</p>
            </div>
          ) : !account.isHub && !policy ? (
            <p className="note" role="status" data-testid="collateral-not-a-hub">
              {account.label} is not a hub and names no fee for collateral, so there is nothing to ask for here. They can back what they owe you from their own wallet: Move, from reserve to this account.
            </p>
          ) : !policy || meta.verified !== true ? (
            <p className="note" role="status">Waiting for the fee of this hub…</p>
          ) : null}
          {pendingRequest > 0n ? (
            <p className="note issue" role="status">
              {`The hub is locking ${formatExactMoney(pendingRequest, meta.decimals)} ${meta.symbol} for you. The network has not confirmed it yet. If the hub cannot lock the money in time, it returns the fee.`}
            </p>
          ) : null}
          {feeExceedsCapacity ? (
            <p className="note issue" role="alert">
              {`The fee is more than you can send through this account (${formatExactMoney(outCapacity, meta.decimals)} ${meta.symbol}).`}
            </p>
          ) : null}
          {excess > 0n && amount > 0n ? (
            <p className="note issue">
              They owe you less than that. {formatExactMoney(excess, meta.decimals)} {meta.symbol} waits until they owe more, but you pay its fee now.
            </p>
          ) : null}
          {review ? (
            <div className="field-row">
              <button type="button" className="btn quiet" disabled={busy} onClick={() => setReview(null)}
                data-testid="collateral-cancel">Cancel</button>
              <button type="button" className="btn primary" disabled={busy || !canQuote}
                onClick={() => reviewCollateral(review)} data-testid="collateral-confirm">
                Confirm fee of {formatExactMoney(review.quote.fee, asTokenDecimals(review.quote.decimals))} {review.quote.symbol}
              </button>
            </div>
          ) : (
            <button type="button" className="btn primary" style={{ width: '100%' }} disabled={busy || !canQuote}
              onClick={() => reviewCollateral(null)} data-testid="collateral-request">
              {busy ? 'Checking…' : 'See the fee'}
            </button>
          )}
        </div>
      ) : null}

      {tab === 'credit' ? (
        <div className="fade-in">
          <div className="field">
            <div className="field-head">
              <span className="field-label">Token</span>
              <details className="ux-help">
                <summary>?</summary>
                <p className="note">Ask {account.label} to let you owe it {meta.symbol} without collateral, up to this amount. As a rule a person at the hub decides.</p>
              </details>
            </div>
            <div className="mode-grid">
              {account.tokens.map(token => (
                <button
                  key={token.tokenId}
                  type="button"
                  className={`mode-card${tokenId === token.tokenId ? ' active' : ''}`}
                  onClick={() => setTokenId(token.tokenId)}
                >
                  <span className="t">{metaOf(token.tokenId).symbol}</span>
                  <span className="s">{metaOf(token.tokenId).name}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span className="field-label">Credit line</span>
            <div className="field-row">
              <input
                className="input big"
                placeholder="0.00"
                inputMode="decimal"
                value={creditText}
                onChange={event => setCreditText(event.target.value)}
                data-testid="credit-amount"
              />
              <span className="muted">{meta.symbol}</span>
            </div>
            {meta.verified !== true && <p className="note" role="status">The assets of this network are not loaded yet.</p>}
          </div>
          <button
            type="button"
            className="btn primary"
            style={{ width: '100%' }}
            disabled={account.disputed || busy || !commandReady || meta.verified !== true || !creditText.trim()}
            onClick={() =>
              void run('Credit requested. The answer of the bank appears under Manage, Credit', async () => {
                if (meta.verified !== true) throw new Error('The network has not confirmed this currency yet. Try again in a moment.');
                const value = parseAmount(creditText, meta.decimals);
                if (value <= 0n) throw new Error('Enter an amount above zero.');
                if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
                await requestCreditFromHub({
                  entityId: wallet.entityId,
                  signerId: wallet.signerId,
                  hubEntityId: counterpartyId,
                  tokenId,
                  amount: value,
                });
              })
            }
            data-testid="credit-request"
          >
            {busy ? 'Asking…' : 'Request credit'}
          </button>
          <BankCreditAnswer hubEntityId={counterpartyId} entityId={wallet.entityId} tokenId={tokenId} bank={account.label} catalog={catalog}
            line={tokenRow?.derived.ownCreditLimit ?? 0n} />
        </div>
      ) : null}

      {tab === 'token' ? (
        <div className="fade-in">
          {addable.length === 0 ? (
            <p className="note">{catalog.length === 0 ? 'The assets of this network are not loaded yet.' : 'This account already has every currency.'}</p>
          ) : (
            <div className="field">
              <span className="field-label">Token</span>
              <div className="mode-grid">
                {addable.map(id => (
                  <button
                    key={id}
                    type="button"
                    className={`mode-card${addTokenId === id ? ' active' : ''}`}
                    onClick={() => setAddTokenId(id)}
                    data-testid={`add-token-${metaOf(id).symbol}`}
                  >
                    <span className="t">{metaOf(id).symbol}</span>
                    <span className="s">{metaOf(id).name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <button
            type="button"
            className="btn primary"
            style={{ width: '100%' }}
            disabled={account.disputed || busy || !commandReady || addTokenId === null}
            onClick={() => {
              if (addTokenId === null) return;
              void run(`Asked for ${metaOf(addTokenId).symbol}. It appears when the other side agrees.`, async () => {
                await send([buildAddTokenTx(counterpartyId, addTokenId)]);
              });
            }}
            data-testid="add-token-submit"
          >
            {busy ? 'Sending…' : 'Add token'}
          </button>
        </div>
      ) : null}

      {tab === 'clauses' ? <ClausesPanel account={account} /> : null}

      {tab === 'dispute' ? <DisputeControls account={account} wallet={wallet} onClose={onClose} /> : null}
    </section>
  );
}
