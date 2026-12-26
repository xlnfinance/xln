import { useEffect, useId, useState } from 'react';
import { getAdapter } from '../runtime/adapter';
import { useApp } from '../runtime/store';
import type {
  AccountCapacityViewInput,
  ReceiveCapacityPlan,
  ReceiveCapacityPlanInput,
} from '@xln/core/account/capacity-plan';
import type { XLNModule } from '@xln/core/node/api/public/runtime-module';
import { peekXLN } from '../runtime/xln-loader';
import { readAccountState } from '../runtime/financial/swap';
import { sendEntityTxs } from '../runtime/tx';
import { formatAmount, formatMoney } from '../runtime/format';
import { catalogForDepository, getTokenMeta } from '../runtime/token-meta';
import { OutsideUsdLimit } from './OutsideUsdLimit';
import { Loading } from './Loading';

type Props = {
  account: NonNullable<AccountCapacityViewInput['account']>;
  ownerEntityId: string;
  signerId: string;
  counterpartyEntityId: string;
  accountLabel: string;
  jurisdiction: string;
  tokenId: number;
  depositoryAddress?: string | undefined;
  requiredAmount: bigint;
  disabled?: boolean;
  /** Show the exact limit without a buffer. The caller waits for committed capacity. */
  onCreditReady?: () => Promise<void>;
};

/** Guard invalid token IDs before calling core, which throws on tokenId <= 0. */
export const planReceiveCapacityForIntent = (
  xln: Pick<XLNModule, 'planReceiveCapacity'> | null,
  input: ReceiveCapacityPlanInput,
): ReceiveCapacityPlan | null =>
  xln && Number.isSafeInteger(input.tokenId) && input.tokenId > 0 && input.requiredInboundAmount > 0n
    ? xln.planReceiveCapacity(input)
    : null;

/** A new receive intent resets to the default working credit choice, regardless of the previous risk choice. */
export function ReceiveCapacity(props: Props) {
  return (
    <ReceiveCapacityIntent
      key={`${props.ownerEntityId}:${props.counterpartyEntityId}:${props.jurisdiction}:${props.tokenId}:${props.requiredAmount}`}
      {...props}
    />
  );
}

function ReceiveCapacityIntent(props: Props) {
  const id = useId();
  // Collateral for a future receipt is not offered yet, so the working choice (credit) is the default.
  const [creditPercent, setCreditPercent] = useState(100);
  const commandReady = useApp(s => s.commandReady);
  const externalWallet = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const [buffer, setBuffer] = useState(!props.onCreditReady);
  const [busy, setBusy] = useState(false);
  const [pendingLimit, setPendingLimit] = useState<bigint | null>(null);
  const [error, setError] = useState('');
  const xln = peekXLN();
  const accountDomain = (props.account as { domain?: { chainId?: number; depositoryAddress?: string } }).domain;
  const depositoryAddress = props.depositoryAddress ?? accountDomain?.depositoryAddress;
  const chainId = accountDomain?.chainId;
  const tokenCatalog = catalogForDepository(externalWallet, rawCatalog, depositoryAddress, chainId);
  const meta = getTokenMeta(props.tokenId, tokenCatalog);
  const tokenMetadataVerified = meta.verified === true;
  const input = {
    account: props.account,
    ownerEntityId: props.ownerEntityId,
    counterpartyEntityId: props.counterpartyEntityId,
    tokenId: props.tokenId,
    requiredInboundAmount: props.requiredAmount,
    collateralPercent: 100 - creditPercent,
    creditBufferBps: buffer ? (1000 as const) : (0 as const),
    allowOpenAccount: false,
  };
  const plan = planReceiveCapacityForIntent(xln, input);
  useEffect(() => {
    if (pendingLimit !== null && plan && plan.currentPeerCreditLimit >= pendingLimit) setPendingLimit(null);
  }, [pendingLimit, plan?.currentPeerCreditLimit]);
  if (!xln || !plan || plan.shortfall === 0n) return null;
  // Six places are plenty to read; 18-decimal coins otherwise print a wall of zeros.
  const money = (value: bigint) => {
    if (!tokenMetadataVerified) return `${value.toString()} base units (Token #${props.tokenId})`;
    const text = formatMoney(value, meta.decimals, Math.min(meta.decimals, 6));
    // "0.007998" not "0.007998000000000000"; "20.00" keeps its cents.
    const trimmed = text.includes('.')
      ? text
          .replace(/0+$/, '')
          .replace(/\.$/, '.00')
          .replace(/\.(\d)$/, '.$10')
      : text;
    return `${trimmed} ${meta.symbol}`;
  };
  const prepare = async () => {
    if (busy || pendingLimit !== null || props.disabled || !props.signerId || !tokenMetadataVerified || plan.status !== 'credit') return;
    const capturedAdapter = getAdapter();
    if (!capturedAdapter) return;
    setBusy(true);
    setError('');
    try {
      const account = await readAccountState(props.ownerEntityId, props.counterpartyEntityId, capturedAdapter);
      const liveState = useApp.getState();
      if (getAdapter() !== capturedAdapter) {
        throw new Error('The wallet changed meanwhile. Look at the limit again.');
      }
      if (String(liveState.activeEntityId ?? '').trim().toLowerCase() !== props.ownerEntityId.toLowerCase()) {
        throw new Error('You switched to another account. Nothing was sent. Look again and retry.');
      }
      if (
        chainId !== undefined &&
        account?.domain &&
        (account.domain.chainId !== chainId ||
          account.domain.depositoryAddress.toLowerCase() !== String(depositoryAddress ?? '').toLowerCase())
      ) {
        throw new Error('The wallet changed meanwhile. Look at the limit again.');
      }
      const latestMeta = getTokenMeta(
        props.tokenId,
        catalogForDepository(liveState.externalWallet, liveState.tokenCatalog, depositoryAddress, chainId),
      );
      if (!latestMeta.verified || latestMeta.decimals !== meta.decimals || latestMeta.symbol !== meta.symbol) {
        throw new Error('The currency changed meanwhile. Look at the limit again.');
      }
      if (props.onCreditReady && !account?.domain) throw new Error('Reconnect this account to continue.');
      const fresh = xln.planReceiveCapacity({ ...input, account });
      if (fresh.status === 'ready') return props.onCreditReady?.();
      if (fresh.status !== 'credit' || fresh.requiredPeerCreditLimit !== plan.requiredPeerCreditLimit)
        throw new Error('The account changed meanwhile. Look at the limit again.');
      await sendEntityTxs(props.ownerEntityId, props.signerId, [...fresh.setupTxs], {
        expectedAdapter: capturedAdapter,
      });
      if (props.onCreditReady) {
        if (getAdapter() !== capturedAdapter || useApp.getState().activeEntityId?.toLowerCase() !== props.ownerEntityId.toLowerCase())
          throw new Error('The wallet changed meanwhile. Look at the limit again.');
        await props.onCreditReady();
      } else {
        setPendingLimit(fresh.requiredPeerCreditLimit);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  if (props.onCreditReady) {
    if (!tokenMetadataVerified || !chainId || !depositoryAddress) return <Loading size="line" label="Checking asset…" />;
    if (plan.status !== 'credit') return <span role="alert">No credit available on {props.accountLabel}.</span>;
    const limit = formatAmount(plan.requiredPeerCreditLimit, meta.decimals, meta.decimals);
    const amount = formatAmount(props.requiredAmount, meta.decimals, meta.decimals);
    return (
      <>
        <button
          type="button"
          className="btn primary sm"
          data-testid="test-money-raise-limit"
          disabled={busy || props.disabled || !props.signerId || !commandReady}
          onClick={() => void prepare()}
        >
          {busy ? 'Confirming limit…' : `Set ${props.accountLabel} limit to ${limit} ${meta.symbol} & receive ${amount}`}
        </button>
        {error && <span role="alert">{error}</span>}
      </>
    );
  }
  return (
    <section className="receive-spectrum" aria-labelledby={`${id}-title`} data-testid="receive-spectrum">
      <div className="field-head">
        <b id={`${id}-title`}>Prepare to receive</b>
        <span>
          {props.accountLabel} · {props.jurisdiction}
        </span>
      </div>
      <p className="note">
        You can receive {money(plan.currentInboundCapacity)} now. {money(plan.shortfall)} more is needed.
      </p>
      <label htmlFor={id} className="sr-only">
        How much of it is backed by collateral
      </label>
      <div className="spectrum-ends">
        <span>100% collateral</span>
        <span>0% collateral</span>
      </div>
      <input
        id={id}
        type="range"
        min={0}
        max={100}
        step={1}
        value={creditPercent}
        disabled={busy || pendingLimit !== null || props.disabled}
        onChange={event => {
          setCreditPercent(Number(event.target.value));
          setError('');
        }}
        aria-valuetext={`${100 - creditPercent}% collateral: ${money(plan.collateralRequired)}; additional credit: ${money(plan.creditIncrease)}`}
        data-testid="receive-spectrum-slider"
      />
      <div className="spectrum-amounts">
        <span>
          Collateral <b>{money(plan.collateralRequired)}</b>
        </span>
        <span>
          New credit <b>{money(plan.creditIncrease)}</b>
        </span>
      </div>
      <div className="segc spectrum-presets" aria-label="Collateral share">
        {[0, 50, 100].map(value => (
          <button
            key={value}
            type="button"
            aria-pressed={creditPercent === value}
            className={creditPercent === value ? 'active' : ''}
            disabled={busy || pendingLimit !== null || props.disabled}
            onClick={() => setCreditPercent(value)}
          >
            {100 - value}% collateral
          </button>
        ))}
      </div>
      {creditPercent > 0 ? (
        <>
          <label className="note spectrum-buffer">
            <input
              type="checkbox"
              checked={buffer}
              disabled={busy || pendingLimit !== null || props.disabled}
              onChange={event => setBuffer(event.target.checked)}
            />{' '}
            Add 10% to the limit for later payments ({money(plan.creditBuffer)})
          </label>
          {plan.requestedCreditBuffer > plan.creditBuffer ? (
            <p className="note">
              Only a part of these 10% fits below the highest limit that is possible. The payment itself fits.
            </p>
          ) : null}
          <p className="note">
            {props.accountLabel} may owe you without collateral: {money(plan.currentPeerCreditLimit)} →{' '}
            {money(plan.requiredPeerCreditLimit ?? plan.currentPeerCreditLimit)}. This limit stays after the payment.
          </p>
          <OutsideUsdLimit entityId={props.ownerEntityId} hubId={props.counterpartyEntityId} tokenId={props.tokenId} />
        </>
      ) : null}
      {plan.status === 'collateral-unavailable' ? (
        <p className="note" role="status">
          A hub cannot lock collateral for money that has not arrived yet. You can accept it as credit.
        </p>
      ) : null}
      {plan.status === 'credit-unavailable' ? (
        <p className="note" role="alert">
          This amount is too large to receive. Enter a smaller one.
        </p>
      ) : null}
      {!tokenMetadataVerified ? (
        <p className="note" role="alert">
          The network has not confirmed this currency yet, so the limit cannot change. Try again in a moment.
        </p>
      ) : null}
      {plan.status === 'collateral-unavailable' && !busy && pendingLimit === null ? (
        // The hub cannot lock collateral for a future receipt yet; the one working choice is a tap away.
        <button
          type="button"
          className="btn primary"
          disabled={props.disabled || !props.signerId || !tokenMetadataVerified}
          onClick={() => setCreditPercent(100)}
          data-testid="receive-spectrum-confirm"
        >
          Accept it as credit instead
        </button>
      ) : (
        <button
          type="button"
          className="btn primary"
          disabled={plan.status !== 'credit' || busy || pendingLimit !== null || props.disabled || !props.signerId || !commandReady || !tokenMetadataVerified}
          onClick={() => void prepare()}
          data-testid="receive-spectrum-confirm"
        >
          {busy ? 'Sending…' : pendingLimit !== null ? 'Waiting for the hub to sign…' : 'Extend credit limit'}
        </button>
      )}
      {error ? (
        <p className="note" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
