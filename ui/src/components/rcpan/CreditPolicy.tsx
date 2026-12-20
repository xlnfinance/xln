import { useEffect, useRef, useState } from 'react';
import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { fetchRelayObservedQuoteBooks } from '@xln/frontend/lib/components/Trading/observed-quote-books';
import { relayUrlFor } from '../../runtime/hosted';
import { resolveSiteBase } from '../../runtime/http';
import { formatAmount } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import { catalogForDepository } from '../../runtime/token-meta';
import { sendEntityTxs } from '../../runtime/tx';
import type { AccountView, WalletView } from '../../runtime/views';
import { CreditLimitForm } from './CreditLimitForm';
import { sameLimits, type Limits } from './limits';

const decimals = asTokenDecimals(USD_CREDIT_MINOR_DECIMALS);
const usd = (value: bigint | null) => (value === null ? '—' : '$' + formatAmount(value, decimals, decimals));
const reason = {
  unconfigured: 'No account limit',
  ok: 'Credit used',
  over_usd_limit: 'Over USD limit',
  over_token_hard_limit: 'Over asset cap',
  missing_quote: 'No quote',
  stale_quote: 'Expired quote',
  insufficient_quote_depth: 'Insufficient depth',
};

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
  maxQuoteAgeMs: number | null;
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
    current.maxQuoteAgeMs !== baseline.maxQuoteAgeMs ||
    current.policyFingerprint !== baseline.policyFingerprint ||
    !sameLimits(configuredLimits(current), baseline.limits)
  );
}

export function CreditUsage({ policy }: { policy: AccountCreditorEvaluation }) {
  if (policy.status === 'unconfigured') return null;
  return (
    <div className={policy.reduceOnly ? 'rc-usage rc-risk' : 'rc-usage'} data-testid="account-credit-usage">
      <span>
        {reason[policy.status]}
        {policy.reduceOnly && ' · no new debt'}
      </span>
      <b>
        {usd(policy.usdUsedMinor)}
        {policy.usdCreditLimitMinor !== null && ' / ' + usd(policy.usdCreditLimitMinor)}
      </b>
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
      maxQuoteAgeMs: policy.maxQuoteAgeMs,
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

  async function save(next: Limits, refresh = false) {
    if (!adapter || getAdapter() !== adapter || useApp.getState().activeEntityId !== entityId) {
      throw new Error('Session changed. Reopen limits.');
    }
    const opened = baseline;
    const openedRevision = policyRevisionRef.current;
    const env = getEmbeddedEnv();
    const expectedJurisdictionRef = getJurisdictionIdentityRef({ chainId, depositoryAddress });
    const observedQuotes = refresh && account.isHub
      ? await fetchRelayObservedQuoteBooks(
          relayUrlFor(resolveSiteBase()),
          counterpartyId,
          expectedJurisdictionRef,
          adapter,
          entityId,
        )
      : undefined;
    if (refresh && !observedQuotes) throw new Error('No market quotes. Limits unchanged.');
    // Re-read after relay I/O. An old dialog must never overwrite newer limits.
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
      throw new Error('Account or limits changed. Reopen to review.');
    }
    const data = {
      counterpartyEntityId: counterpartyId,
      ...next,
      expectedPolicyFingerprint: opened.policyFingerprint,
      ...(observedQuotes ? { observedQuotes } : {}),
      ...(opened.maxQuoteAgeMs === null ? {} : { maxQuoteAgeMs: opened.maxQuoteAgeMs }),
    };
    await sendEntityTxs(entityId, signerId, [{ type: 'setAccountCreditPolicy', data }], { expectedAdapter: adapter });
    toast(refresh ? 'Market quotes submitted' : 'Credit limits submitted');
    close();
  }

  return (
    <CreditLimitForm
      key={key}
      limits={baseline.limits}
      catalog={tokens}
      decimals={decimals}
      onClose={close}
      disabled={!ready || account.disputed || baselineChanged}
      changed={baselineChanged}
      canRefresh={account.isHub && baseline.limits.usdCreditLimitMinor !== null && !baselineChanged}
      onSave={save}
    />
  );
}
