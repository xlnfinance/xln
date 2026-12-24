import { useEffect, useRef, useState } from 'react';
import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { counterpartyFeePolicy } from '../../runtime/financial/manage';
import { unsecuredOf } from '../../runtime/financial/sovereignty';
import { formatMoney, formatUsdMinor } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { catalogForDepository, getTokenMeta } from '../../runtime/token-meta';
import { sendEntityTxs } from '../../runtime/tx';
import type { AccountView, WalletView } from '../../runtime/views';
import { CreditLimitForm } from './CreditLimitForm';
import { sameLimits, type Limits } from './limits';

const decimals = asTokenDecimals(USD_CREDIT_MINOR_DECIMALS);
const over = {
  ok: '',
  over_usd_limit: ' · over the dollar limit',
  over_token_hard_limit: ' · over the limit of a currency',
};

/** Cents as in the rows below it; a whole number of dollars stays short. */
const usedText = (minor: bigint): string => minor % 10n ** BigInt(decimals) === 0n ? formatUsdMinor(minor) : `$${formatMoney(minor, decimals)}`;

/** Why the used part is another sum than "Unsecured". Empty while both count the same money. */
function usageNotes(policy: AccountCreditorEvaluation, account: AccountView): string[] {
  const { depositoryAddress, chainId } = account.doc.state.domain;
  const { externalWallet, tokenCatalog } = useApp.getState();
  const catalog = catalogForDepository(externalWallet, tokenCatalog, depositoryAddress, chainId);
  const uncounted = policy.tokens.filter(row => row.usdMinor === null && row.debtMinor > 0n).map(row => {
    const { symbol, verified } = getTokenMeta(row.tokenId, catalog);
    return verified ? symbol : `#${row.tokenId}`;
  });
  const more = policy.tokens.some(row => {
    const token = account.tokens.find(entry => entry.tokenId === row.tokenId);
    return row.usdMinor !== null && row.debtMinor !== (token ? unsecuredOf(token) : 0n);
  });
  return [
    more ? 'Savings, loans and money on its way to you count here too.' : '',
    uncounted.length > 0 ? `Without ${uncounted.join(', ')}: this limit has no price for it.` : '',
  ].filter(Boolean);
}

export function configuredLimits(policy: AccountCreditorEvaluation): Limits {
  const tokenHardLimits: Record<number, bigint> = {};
  for (const lane of policy.tokens) {
    if (lane.hardLimitMinor !== null) tokenHardLimits[lane.tokenId] = lane.hardLimitMinor;
  }
  return {
    usdCreditLimitMinor: policy.usdCreditLimitMinor,
    maxRebalanceFeeBps: policy.maxRebalanceFeeBps,
    tokenHardLimits,
  };
}

export type CreditPolicyBaseline = Readonly<{
  key: string;
  entityId: string;
  counterpartyId: string;
  policyFingerprint: string;
  limits: Limits;
}>;

export function isCreditPolicyChangedSinceOpen(
  baseline: Omit<CreditPolicyBaseline, 'key'>,
  current: AccountCreditorEvaluation,
  expectedEntityId: string,
  expectedCounterpartyId: string,
): boolean {
  return (
    baseline.entityId !== expectedEntityId ||
    baseline.counterpartyId !== expectedCounterpartyId ||
    current.entityId !== expectedEntityId ||
    current.counterpartyId !== expectedCounterpartyId ||
    current.policyFingerprint !== baseline.policyFingerprint ||
    !sameLimits(configuredLimits(current), baseline.limits)
  );
}

/** The part of the one dollar limit of an Account that its tokens use together, as the Runtime counts it before it lets more in. */
export function CreditUsage({ policy, account }: { policy: AccountCreditorEvaluation; account: AccountView }) {
  if (policy.status === 'unconfigured') return null;
  return (
    <div className={policy.reduceOnly ? 'rc-usage rc-risk' : 'rc-usage'} data-testid="account-credit-usage">
      <span>
        Used of what {account.label} may owe you
        {over[policy.status]}
        {policy.reduceOnly && ' · no new debt'}
      </span>
      <b>
        {usedText(policy.usdUsedMinor)}
        {policy.usdCreditLimitMinor !== null && ' / ' + formatUsdMinor(policy.usdCreditLimitMinor)}
      </b>
      {usageNotes(policy, account).map(note => <p key={note} className="note">{note}</p>)}
    </div>
  );
}

export function CreditPolicy({
  policy,
  wallet,
  account,
  close,
}: {
  policy: AccountCreditorEvaluation;
  wallet: WalletView;
  account: AccountView;
  close: () => void;
}) {
  const { entityId, signerId } = wallet;
  const { counterpartyId, doc } = account;
  const { chainId, depositoryAddress } = doc.state.domain;
  const external = useApp(s => s.externalWallet);
  const catalog = useApp(s => s.tokenCatalog);
  const ready = useApp(s => s.commandReady);
  const toast = useApp(s => s.toast);
  const [adapter] = useState(getAdapter);
  const bound = catalogForDepository(external, catalog, depositoryAddress, chainId);
  const tokens = bound.filter(meta => account.tokens.some(t => t.tokenId === meta.tokenId));
  const automatic = tokens.flatMap(({ tokenId, symbol, decimals }) => {
    const own = doc.shadow.rebalance.policy.get(tokenId);
    const fee = counterpartyFeePolicy(doc, account.isLeft, tokenId, Date.now());
    // Equal limits mean that this person asks by hand.
    if (!own || !fee || own.r2cRequestSoftLimit === own.hardLimit) return [];
    return [{ symbol, decimals, fee, softLimit: own.r2cRequestSoftLimit, maxFee: own.maxAcceptableFee }];
  });
  const limits = configuredLimits(policy);
  const key = [
    entityId,
    signerId,
    chainId,
    depositoryAddress,
    counterpartyId,
    policy.entityId,
    policy.counterpartyId,
    ...tokens.map(t => t.tokenId + '/' + t.decimals),
  ].join(':');
  // Snapshot the policy as opened so background updates cannot bypass save() guards
  // and silently overwrite newer limits with stale form state.
  const baselineRef = useRef<CreditPolicyBaseline | null>(null);
  const baselineChangedRef = useRef(false);
  const policyRevisionRef = useRef(0);
  if (baselineRef.current === null || baselineRef.current.key !== key) {
    baselineRef.current = {
      key,
      entityId: policy.entityId,
      counterpartyId: policy.counterpartyId,
      policyFingerprint: policy.policyFingerprint,
      limits,
    };
    baselineChangedRef.current = false;
    policyRevisionRef.current += 1;
  }
  const baseline = baselineRef.current;
  const baselineChanged = isCreditPolicyChangedSinceOpen(baseline, policy, entityId, counterpartyId);
  if (baselineChanged && !baselineChangedRef.current) {
    baselineChangedRef.current = true;
    policyRevisionRef.current += 1;
  }

  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  async function save(next: Limits) {
    if (!adapter || getAdapter() !== adapter || useApp.getState().activeEntityId !== entityId) {
      throw new Error('The wallet changed meanwhile. Open this form again.');
    }
    const opened = baseline;
    const openedRevision = policyRevisionRef.current;
    const env = getEmbeddedEnv();
    // Read again before saving. An old dialog must never overwrite newer limits.
    const current = await adapter.read<AccountCreditorEvaluation>(`entity/${entityId}/account-credit-policy`, {
      accountId: counterpartyId,
    });
    if (
      !open.current ||
      getAdapter() !== adapter ||
      useApp.getState().activeEntityId !== entityId ||
      getEmbeddedEnv() !== env ||
      policyRevisionRef.current !== openedRevision ||
      baselineChangedRef.current ||
      !current ||
      baselineRef.current?.key !== opened.key ||
      isCreditPolicyChangedSinceOpen(opened, current, entityId, counterpartyId)
    ) {
      throw new Error('The account or its limits changed meanwhile. Open this form again.');
    }
    const data = { counterpartyEntityId: counterpartyId, ...next, expectedPolicyFingerprint: opened.policyFingerprint };
    await sendEntityTxs(entityId, signerId, [{ type: 'setAccountCreditPolicy', data }], { expectedAdapter: adapter });
    toast('Credit limits sent');
    close();
  }

  return (
    <CreditLimitForm
      key={key}
      limits={baseline.limits}
      catalog={tokens}
      decimals={decimals}
      disabled={!ready || account.disputed || baselineChanged}
      changed={baselineChanged}
      uncounted={policy.tokens.filter(row => row.usdMinor === null).map(row => row.tokenId)}
      automatic={automatic}
      onSave={save}
    />
  );
}
