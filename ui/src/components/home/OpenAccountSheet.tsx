import {
  getHubOpeningCredit,
  readSavedCollateralPolicy,
} from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { hasTokenUsdRate } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { useState } from 'react';
import { Sheet } from '../Sheet';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { accountDisputeConfig, gossipProfile } from '../../runtime/financial/roles';
import { collateralPolicyInputs } from '../../runtime/financial/collateral-policy';
import { parseAmount, shortId, amountInputText } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { WalletView } from '../../runtime/views';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { useAdapterRead, useSubmission } from '../../runtime/hooks';
import { getEmbeddedEnv } from '../../runtime/adapter';
import { accountOpenedOrPending } from '../../runtime/hosted';
import { prepareAccountRoutes } from '../../runtime/account-routes';
import { getXLN } from '../../runtime/xln-loader';

export function OpenAccountSheet({ wallet, onClose }: { wallet: WalletView; onClose: () => void }) {
  const commandReady = useApp(s => s.commandReady);
  const toast = useApp(s => s.toast);
  const selectedTokenId = useApp(s => s.selectedTokenId);
  const [targetId, setTargetId] = useState('');
  const peerRead = useAdapterRead<RuntimeAdapterEntitySummary[]>(
    /^0x[0-9a-f]{64}$/.test(targetId) ? 'entities' : null,
    { entityId: targetId },
  );
  const summaries = peerRead.data ?? wallet.summaries;
  const [typedCredit, setTypedCredit] = useState<string | null>(null);
  const [policy] = useState(readSavedCollateralPolicy);
  const [autoCollateral, setAutoCollateral] = useState(policy.mode === 'autopilot');
  const [edited, setEdited] = useState<Partial<ReturnType<typeof collateralPolicyInputs>>>({});
  const { busy, submit } = useSubmission<'open'>();
  const meta = getTokenMeta(selectedTokenId);
  // Dollars on this device, token units in the signed Account: derived on render, since the catalog loads late.
  const limits = { ...collateralPolicyInputs(policy, selectedTokenId, meta.decimals), ...edited };
  const hubCredit = wallet.hubs.has(targetId) && hasTokenUsdRate(selectedTokenId) ? getHubOpeningCredit(selectedTokenId) : 0n;
  const creditText = typedCredit ?? (targetId ? amountInputText(hubCredit, meta.decimals) : '');
  const existing = new Set(wallet.accounts.map(account => account.counterpartyId));
  const jurisdiction = wallet.frame?.activeEntity?.core.config.jurisdiction;
  const targetJurisdiction = summaries.find(summary => summary.entityId.toLowerCase() === targetId)?.jurisdiction;
  const compatibleTarget = sameJurisdictionIdentity(jurisdiction, targetJurisdiction);
  const candidates = wallet.summaries
    .filter(summary => sameJurisdictionIdentity(jurisdiction, summary.jurisdiction))
    .map(summary => summary.entityId.toLowerCase())
    .filter(id => id && id !== wallet.entityId && !existing.has(id));

  const openAccount = async (): Promise<void> => {
    if (!wallet.entityId || !wallet.signerId || !targetId) return;
    if (!compatibleTarget) {
      toast('Choose a counterparty in the same jurisdiction and contract stack.', 'danger');
      return;
    }
    await submit('open', async () => {
      if (meta.verified !== true) throw new Error('Token metadata unavailable from Depository');
      const creditAmount = creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
      // Same optional policy the SvelteKit hub onboarding attaches: the hub tops up
      // collateral on its own once the soft limit is crossed, up to the hard limit.
      let rebalancePolicy: { r2cRequestSoftLimit: bigint; hardLimit: bigint; maxAcceptableFee: bigint } | null = null;
      if (autoCollateral && wallet.hubs.has(targetId)) {
        const r2cRequestSoftLimit = parseAmount(limits.soft || '0', meta.decimals);
        const hardLimit = parseAmount(limits.hard || '0', meta.decimals);
        const maxAcceptableFee = parseAmount(limits.fee || '0', meta.decimals);
        if (r2cRequestSoftLimit <= 0n || hardLimit < r2cRequestSoftLimit || maxAcceptableFee < 0n)
          throw new Error('Soft limit must be positive and the hard limit at least as large');
        rebalancePolicy = { r2cRequestSoftLimit, hardLimit, maxAcceptableFee };
      }
      // A hub answers a dispute in an hour and a person in a day. The pair is
      // signed into the Account and can never be renegotiated, so it is derived
      // from both parties' committed or gossiped roles; an unknown role refuses
      // the proposal instead of granting the counterparty a day it is not owed.
      const disputeConfig = accountDisputeConfig({
        entityId: wallet.entityId,
        counterpartyId: targetId,
        summaries,
      });
      // The wallet host may already be opening its first hub Account; a second
      // open for the same pair would only be rejected by the Entity.
      const env = getEmbeddedEnv();
      if (env) {
        await prepareAccountRoutes(await getXLN(), env, [targetId]);
        if (getEmbeddedEnv() !== env) throw new Error('Wallet changed. Reopen the account form.');
      }
      if (env && accountOpenedOrPending(env, wallet.entityId, targetId)) {
        toast('An account with this counterparty is already open or being opened.');
        onClose();
        return;
      }
      await sendEntityTxs(wallet.entityId, wallet.signerId, [
        {
          type: 'openAccount',
          data: {
            targetEntityId: targetId,
            creditAmount,
            tokenId: selectedTokenId,
            disputeConfig,
            ...(rebalancePolicy ? { rebalancePolicy } : {}),
          },
        },
      ]);
      toast('Account proposed');
      onClose();
    });
  };

  const chooseTarget = (id: string): void => {
    setTargetId(id);
    setTypedCredit(null);
  };

  /** Routing fee, swap fee and jurisdiction, straight off the signed profile. */
  const counterpartyTerms = (id: string): string => {
    const metadata = gossipProfile(id)?.metadata;
    if (!metadata) return 'terms not published yet';
    const parts: string[] = [];
    if (Number.isFinite(metadata.routingFeePPM)) parts.push(`${metadata.routingFeePPM / 10_000}% fee to route a payment`);
    if (Number.isSafeInteger(metadata.swapTakerFeeBps)) parts.push(`${Number(metadata.swapTakerFeeBps) / 100}% fee per swap`);
    const jurisdiction = String(metadata.jurisdiction?.name || '').trim();
    if (jurisdiction) parts.push(`on ${jurisdiction}`);
    return parts.length > 0 ? parts.join(' · ') : 'terms not published yet';
  };

  return (
    <Sheet title="Open account" onClose={onClose}>
      <div className="field">
        <span className="field-label">Counterparty</span>
        {candidates.map(id => (
          <button
            key={id}
            type="button"
            className={`picker-option${targetId === id ? ' active' : ''}`}
            style={{ padding: '10px 10px' }}
            onClick={() => chooseTarget(id)}
          >
            <span className="t">
              {wallet.names.get(id) || 'Entity'}
              {wallet.hubs.has(id) ? <span className="chip hub">hub</span> : null}
            </span>
            <span className="hash">{shortId(id, 10, 6)}</span>
            {/* What actually decides who to open an account with: what they
						    charge to route and to take a swap, and where they are. */}
            <span className="s">{counterpartyTerms(id)}</span>
          </button>
        ))}
        <input
          className="input mono"
          placeholder="or paste an entity id, 0x…"
          value={targetId}
          onChange={event => chooseTarget(event.target.value.trim().toLowerCase())}
          spellCheck={false}
          data-testid="open-account-target"
        />
      </div>
      {peerRead.loading ? (
        <p className="note" role="status">
          Verifying counterparty profile…
        </p>
      ) : null}
      {peerRead.error ? (
        <p className="note" role="alert">
          {peerRead.error}
        </p>
      ) : null}
      {targetId && !compatibleTarget && !peerRead.loading ? (
        <p className="note" role="alert">
          Choose a counterparty in the same jurisdiction and contract stack. Unknown networks cannot be verified.
        </p>
      ) : null}
      <div className="field">
        <span className="field-label">Credit line you extend · optional</span>
        <div className="field-row">
          <input
            className="input"
            placeholder="0.00"
            inputMode="decimal"
            value={creditText}
            onChange={event => setTypedCredit(event.target.value)}
            data-testid="open-account-credit"
          />
          <span className="muted">{meta.symbol}</span>
        </div>
        <p className="note">Credit lets them owe you up to this amount, so they can pay you without pre-funding.</p>
        {meta.verified !== true ? (
          <p className="note" role="alert">
            Token metadata unavailable from Depository for token #{selectedTokenId}.
          </p>
        ) : null}
      </div>
      {wallet.hubs.has(targetId) ? (
        <div className="field">
          <label className="setting" style={{ padding: '6px 0', cursor: 'pointer' }}>
            <span className="t">Automatic collateral from the hub</span>
            <input
              type="checkbox"
              checked={autoCollateral}
              onChange={event => setAutoCollateral(event.target.checked)}
              data-testid="open-auto-collateral"
            />
          </label>
          {autoCollateral ? (
            <div className="fade-in">
              <div className="field-row" style={{ marginTop: 8 }}>
                <input
                  className="input"
                  placeholder="Soft limit"
                  inputMode="decimal"
                  value={limits.soft}
                  onChange={event => setEdited(current => ({ ...current, soft: event.target.value }))}
                />
                <input
                  className="input"
                  placeholder="Hard limit"
                  inputMode="decimal"
                  value={limits.hard}
                  onChange={event => setEdited(current => ({ ...current, hard: event.target.value }))}
                />
                <input
                  className="input"
                  placeholder="Max fee"
                  inputMode="decimal"
                  value={limits.fee}
                  onChange={event => setEdited(current => ({ ...current, fee: event.target.value }))}
                />
              </div>
              <p className="note">
                When what the hub owes you passes the soft limit, it locks collateral for you (up to the hard limit) and
                charges at most this fee per top-up. Amounts are in {meta.symbol}.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        className="btn"
        disabled={!commandReady || !/^0x[0-9a-f]{64}$/.test(targetId) || !compatibleTarget || meta.verified !== true || busy !== null}
        onClick={() => void openAccount()}
        data-testid="open-account-submit"
      >
        {busy ? 'Proposing…' : 'Propose account'}
      </button>
    </Sheet>
  );
}
