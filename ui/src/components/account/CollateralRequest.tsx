import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import { confirmedCollateralTx, readCollateralQuote, type CollateralQuote } from '@xln/frontend/lib/components/Entity/account/collateral-quote';
import { getAdapter, requireAdapter } from '../../runtime/adapter';
import { collateralFee, counterpartyFeePolicy } from '../../runtime/financial/manage';
import { amountInputText, formatExactMoney, formatMoney, parseAmount } from '../../runtime/format';
import { useSubmission } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { catalogForDepository, getTokenMeta } from '../../runtime/token-meta';
import { sendEntityTxs } from '../../runtime/tx';
import type { AccountView, WalletView } from '../../runtime/views';
import { tokenChoices } from '../choices';
import { Picker } from '../Picker';
import { MoneyTerm } from '../MoneyTerm';
import type { AccountManagePreview } from './ManageSheet';

/** Asks the other side to lock its own money for what it owes. Manage and Security show this one form. */
export function CollateralRequest({ account, wallet, onClose, initialTokenId, onPreviewChange }: {
  account: AccountView;
  wallet: WalletView;
  onClose: () => void;
  initialTokenId: number;
  onPreviewChange?: ((preview: AccountManagePreview | null) => void) | undefined;
}) {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const external = useApp(s => s.externalWallet);
  const tokens = useApp(s => s.tokenCatalog);
  const [tokenId, setTokenId] = useState(initialTokenId);
  const [amountText, setAmountText] = useState('');
  const { busy: sending, submit } = useSubmission<'manage'>();
  const busy = sending !== null;
  const { chainId, depositoryAddress } = account.doc.state.domain;
  const stack = getJurisdictionStackId(account.doc.state.domain);
  const catalog = catalogForDepository(external, tokens, depositoryAddress, chainId);
  const ownTokens = tokenChoices(account.tokens.map(token => token.tokenId), catalog);
  const meta = getTokenMeta(tokenId, catalog);
  const counterpartyId = account.counterpartyId;
  const policy = counterpartyFeePolicy(account.doc, account.isLeft, tokenId, Date.now());
  const amount = useMemo(() => {
    try {
      return amountText.trim() ? parseAmount(amountText, meta.decimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amountText, meta.decimals]);
  const fee = policy && amount > 0n ? collateralFee(policy, amount) : 0n;
  const net = amount > fee ? amount - fee : 0n;

  useEffect(() => {
    onPreviewChange?.(amount > 0n ? { tokenId, kind: 'collateral', amount, netAmount: net } : null);
  }, [tokenId, amount, net, onPreviewChange]);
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

  useLayoutEffect(() => {
    setReview(null);
    return () => { revision.current++; };
  }, [wallet.entityId, wallet.signerId, counterpartyId, stack, amountText, tokenId, meta.symbol,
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

  return (
    <div className="fade-in">
      <div className="field">
        <div className="field-head">
          <span className="field-label">Token</span>
          <details className="ux-help">
            <summary>?</summary>
            <p className="note">Ask {account.label} to lock its own money for what it owes you. The fee comes out of the amount.</p>
          </details>
        </div>
        <Picker label="Token" testId="collateral-token" choices={ownTokens} value={tokenId} onChange={setTokenId} disabled={busy} />
      </div>
      <div className="field">
        <div className="field-head">
          <span className="field-label">Amount</span>
          {uncoveredPromise > 0n ? (
            <span className="num" style={{ color: 'var(--risk)' }}>
              {formatMoney(uncoveredPromise, meta.decimals)} {meta.symbol} <MoneyTerm word="unsecured" other={account} />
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
  );
}
