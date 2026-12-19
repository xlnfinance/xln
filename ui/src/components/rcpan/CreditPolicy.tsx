import { useEffect, useRef, useState } from 'react';
import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { getAdapter, getEmbeddedEnv } from '../../runtime/adapter';
import { fetchRelayObservedQuoteBooks } from '../../runtime/financial/hub-opening';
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

function configuredLimits(policy: AccountCreditorEvaluation): Limits {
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

  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  async function save(next: Limits, refresh = false) {
    if (!adapter || getAdapter() !== adapter || useApp.getState().activeEntityId !== entityId) {
      throw new Error('Session changed. Reopen limits.');
    }
    const env = getEmbeddedEnv();
    const observedQuotes = refresh && account.isHub && env
      ? await fetchRelayObservedQuoteBooks(relayUrlFor(resolveSiteBase()), counterpartyId)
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
      !current ||
      current.entityId !== entityId ||
      current.counterpartyId !== counterpartyId ||
      current.maxQuoteAgeMs !== policy.maxQuoteAgeMs ||
      !sameLimits(configuredLimits(current), limits)
    ) {
      throw new Error('Account or limits changed. Reopen to review.');
    }
    const data = {
      counterpartyEntityId: counterpartyId,
      ...next,
      ...(observedQuotes ? { observedQuotes } : {}),
      ...(current.maxQuoteAgeMs === null ? {} : { maxQuoteAgeMs: current.maxQuoteAgeMs }),
    };
    await sendEntityTxs(entityId, signerId, [{ type: 'setAccountCreditPolicy', data }], { expectedAdapter: adapter });
    toast(refresh ? 'Market quotes submitted' : 'Credit limits submitted');
    close();
  }

  const key = [
    entityId,
    signerId,
    chainId,
    depositoryAddress,
    counterpartyId,
    ...tokens.map(t => t.tokenId + '/' + t.decimals),
  ].join(':');
  return (
    <CreditLimitForm
      key={key}
      limits={limits}
      catalog={tokens}
      decimals={decimals}
      onClose={close}
      disabled={!ready || account.disputed || policy.entityId !== entityId || policy.counterpartyId !== counterpartyId}
      canRefresh={account.isHub && Boolean(getEmbeddedEnv()) && policy.usdCreditLimitMinor !== null}
      onSave={save}
    />
  );
}
