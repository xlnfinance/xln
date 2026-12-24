import { useEffect, useMemo, useState } from 'react';
import { resolveTokenUsdAnchor, wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '@xln/core/protocol/units';
import { hasDollarRate } from '../../runtime/financial/prices';
import { amountInputText, formatMoney, formatUsdMinor, parseAmount } from '../../runtime/format';
import { useSubmission } from '../../runtime/hooks';
import { useApp } from '../../runtime/store';
import { catalogForDepository, getTokenMeta } from '../../runtime/token-meta';
import { sendEntityTxs } from '../../runtime/tx';
import type { AccountView, WalletView } from '../../runtime/views';
import { tokenChoices } from '../choices';
import { configuredLimits } from '../rcpan/CreditPolicy';
import { dollarLimitForLine } from '../rcpan/limits';
import { OutsideUsdLimit } from '../OutsideUsdLimit';
import { Picker } from '../Picker';
import { CreditChange } from './CreditChange';
import type { AccountManagePreview } from './ManageSheet';

export type SentLimit = { tokenId: number; amount: bigint; text: string };

/** The credit line that this side gives: the most the other side may owe without collateral. */
export function ExtendCredit({ account, wallet, initialTokenId, onLimits, onSent, onPreviewChange }: {
  account: AccountView;
  wallet: WalletView;
  initialTokenId: number;
  onLimits: () => void;
  onSent: (limit: SentLimit) => void;
  onPreviewChange?: ((preview: AccountManagePreview | null) => void) | undefined;
}) {
  const toast = useApp(s => s.toast);
  const commandReady = useApp(s => s.commandReady);
  const external = useApp(s => s.externalWallet);
  const rawCatalog = useApp(s => s.tokenCatalog);
  const [tokenId, setTokenId] = useState(initialTokenId);
  const [text, setText] = useState('');
  const [both, setBoth] = useState(true);
  const { busy, submit } = useSubmission<'extend'>();
  const { label, counterpartyId } = account;
  const { chainId, depositoryAddress } = account.doc.state.domain;
  const catalog = catalogForDepository(external, rawCatalog, depositoryAddress, chainId);
  const meta = getTokenMeta(tokenId, catalog);
  const verified = meta.verified === true;
  const typed = text.trim() !== '';
  const amount = useMemo(() => {
    try {
      return typed ? parseAmount(text, meta.decimals) : null;
    } catch {
      return null;
    }
  }, [text, typed, meta.decimals]);
  const row = account.tokens.find(token => token.tokenId === tokenId)?.derived;
  const present = row?.peerCreditLimit ?? 0n;
  const owed = row?.outPeerCredit ?? 0n;
  const line = amount ?? present;
  // A lower line does not take back a debt that exists.
  const loss = line > owed ? line : owed;
  // The own Entity refuses a line above its own cap. Lowering a line is always possible.
  const policy = account.doc.creditorPolicy;
  const lane = policy?.tokens.find(entry => entry.tokenId === tokenId);
  const cap = lane?.hardLimitMinor ?? null;
  const overCap = cap !== null && amount !== null && amount > cap && amount > (lane?.peerCreditLimitMinor ?? 0n);
  // The presets are dollars. A token without a committed rate keeps them as its own amount.
  const inDollars = verified && hasDollarRate(asTokenId(tokenId));
  const presetText = (preset: number): string =>
    inDollars ? amountInputText(wholeUsdToTokenAmount(asTokenId(tokenId), BigInt(preset)), meta.decimals) : String(preset);
  const added = (preset: number): string =>
    amountInputText((amount ?? present) + parseAmount(presetText(preset), meta.decimals), meta.decimals);
  const anchor = resolveTokenUsdAnchor(wallet.frame?.activeEntity?.core?.config.jurisdiction?.usdReferenceTokens, asTokenId(tokenId));
  const together = policy?.usdCreditLimitMinor ?? null;
  const newTogether = policy && amount !== null && amount > present ? dollarLimitForLine(policy, tokenId, anchor, amount) : null;
  const money = (value: bigint): string => `${formatMoney(value, meta.decimals)} ${meta.symbol}`;
  const blocked = account.dispute !== 'none';

  useEffect(() => {
    onPreviewChange?.(verified && amount !== null ? { tokenId, kind: 'extend-credit', amount } : null);
  }, [verified, amount, tokenId, onPreviewChange]);
  useEffect(() => () => onPreviewChange?.(null), [onPreviewChange]);

  const extend = () => submit('extend', async () => {
    if (!wallet.signerId) throw new Error('This wallet cannot sign here.');
    if (!verified) throw new Error('The network has not confirmed this currency yet. Try again in a moment.');
    if (!typed) throw new Error('Enter a credit limit. 0 allows no new credit.');
    const value = parseAmount(text, meta.decimals);
    if (value < 0n) throw new Error('The limit cannot be negative.');
    await sendEntityTxs(wallet.entityId, wallet.signerId, [
      ...(both && policy && newTogether !== null ? [{
        type: 'setAccountCreditPolicy' as const,
        data: {
          counterpartyEntityId: counterpartyId, ...configuredLimits(policy), usdCreditLimitMinor: newTogether,
          expectedPolicyFingerprint: policy.policyFingerprint,
        },
      }] : []),
      { type: 'extendCredit', data: { counterpartyEntityId: counterpartyId, tokenId, amount: value } },
    ]);
    toast(`Limit of ${money(value)} sent. It counts once ${label} signs it.`);
    onSent({ tokenId, amount: value, text: money(value) });
  });

  return (
    <>
      <div className="field">
        <span className="field-label">Token</span>
        <Picker label="Token" testId="extend-credit-token" choices={tokenChoices(account.tokens.map(token => token.tokenId), catalog)}
          value={tokenId} onChange={id => { setTokenId(id); setText(''); }} />
      </div>
      <label className="field">
        <span className="field-label">New limit without collateral</span>
        <span className="field-row">
          <input className="input big" placeholder="0.00" inputMode="decimal" value={text} onChange={event => setText(event.target.value)} autoFocus data-testid="extend-credit-amount" />
          <span className="muted">{meta.symbol}</span>
        </span>
      </label>
      {([['Add', [100, 500, 1_000]], ['Set to', [1_000, 5_000, 10_000]]] as const).map(([what, presets]) => (
        <div key={what} className="credit-add">
          <span className="note">{what}</span>
          <div className="chips">
            {presets.map(preset => (
              <button key={preset} type="button" onClick={() => setText(what === 'Add' ? added(preset) : presetText(preset))}>
                {what === 'Add' ? '+' : ''}{inDollars ? '$' : ''}{preset.toLocaleString('en-US')}
              </button>
            ))}
          </div>
        </div>
      ))}
      <CreditChange label={label} owed={owed} present={present} next={amount} money={value => formatMoney(value, meta.decimals)} />
      <p className="note" data-testid="extend-credit-loss">
        {loss > 0n ? `You can lose up to ${money(loss)} if ${label} never pays.` : `${label} cannot owe you ${meta.symbol}, so you can lose none here.`}
      </p>
      {verified ? null : (
        <p className="note issue" role="alert">The network has not confirmed this currency yet. Try again in a moment.</p>
      )}
      {amount !== null && amount < owed ? (
        <p className="note">{label} already owes you {money(owed)}. That stays owed. A lower limit only stops new debt.</p>
      ) : null}
      {overCap && cap !== null ? (
        <p className="note" role="alert" data-testid="credit-over-cap">
          Your own limit for {meta.symbol} in this account is {money(cap)}.{' '}
          <button type="button" className="link" onClick={onLimits}>Change your limits</button>
        </p>
      ) : newTogether !== null && together !== null ? (
        <label className="credit-both" data-testid="credit-over-together">
          <input type="checkbox" checked={both} onChange={event => setBoth(event.target.checked)} />
          <span>
            Also raise your limit for all tokens of {label} together from {formatUsdMinor(together)} to {formatUsdMinor(newTogether)}. Without it {label} cannot
            owe you more than {formatUsdMinor(together)}.
          </span>
        </label>
      ) : null}
      <OutsideUsdLimit entityId={wallet.entityId} hubId={counterpartyId} tokenId={tokenId} />
      <div className="kv">
        <span className="k">Fee</span>
        <span className="v">$0</span>
      </div>
      <button type="button" className="btn primary wide" disabled={blocked || busy !== null || !commandReady || !verified || !typed || overCap}
        onClick={() => void extend()} data-testid="extend-credit-submit">
        {busy ? 'Sending…' : amount === null ? 'Set the new limit' : `${amount < present ? 'Lower the limit to' : 'Raise the limit to'} ${money(amount)}`}
      </button>
    </>
  );
}
