import { useId, useLayoutEffect, useRef } from 'react';
import { defaultAccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { DEFAULT_MAX_REBALANCE_FEE_BPS } from '@xln/core/account/credit-policy/types';
import { getTokenUsdMicros } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import { getJurisdictionIdentityRef, sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { prepareAccountRoutes } from '../../runtime/account-routes';
import { getAdapter, getEmbeddedEnv, requireAdapter } from '../../runtime/adapter';
import { buildVerifiedHubOpeningTxs, resolveOpeningUsdCreditLimitMinor } from '../../runtime/financial/hub-opening';
import { hasDollarRate } from '../../runtime/financial/prices';
import { knownHubRole } from '../../runtime/financial/roles';
import { parseAmount } from '../../runtime/format';
import { useSubmission } from '../../runtime/hooks';
import { accountOpenedOrPending } from '../../runtime/hosted';
import { useApp } from '../../runtime/store';
import { useStartToken } from '../../runtime/token-meta';
import { sendEntityTxs } from '../../runtime/tx';
import type { WalletView } from '../../runtime/views';
import { getXLN } from '../../runtime/xln-loader';
import type { HubInvitation } from '../../screens/invoice-checkout';
import { Sheet } from '../Sheet';
import { OpeningCounterparty } from './OpeningCounterparty';
import { useOpeningCounterparty } from './opening-counterparty';
import { OpeningTerms, useOpeningTerms } from './OpeningTerms';

export { accountCandidates, existingAccountNote, hubInvitationIssue, reviewInvitedHub } from './opening-counterparty';
export { listedHubCredit } from './OpeningTerms';

/** A remote send can finish after Escape, even after the same wallet has opened another sheet. */
export function openingFeedback(
  mounted: { current: boolean }, entityId: string, onClose: () => void,
  adapter: ReturnType<typeof getAdapter>, env: ReturnType<typeof getEmbeddedEnv>,
) {
  const current = () => mounted.current && useApp.getState().activeEntityId === entityId &&
    getAdapter() === adapter && getEmbeddedEnv() === env;
  function finish(message: string) {
    if (!current()) return;
    useApp.getState().toast(message);
    onClose();
  }
  return { current, finish };
}

export function OpenAccountSheet({ wallet, invitation, onClose }: {
  wallet: WalletView;
  invitation?: HubInvitation | null;
  onClose: () => void;
}) {
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const commandReady = useApp(s => s.commandReady);
  const selectedTokenId = useStartToken(wallet);
  const counterparty = useOpeningCounterparty(wallet, invitation);
  const { targetId, verifiedHub, jurisdiction, invitationIssue, canOpen } = counterparty;
  const terms = useOpeningTerms(selectedTokenId, counterparty);
  const { meta, policy, limits, creditText, autoCollateral, useDefaults } = terms;
  const { busy, submit } = useSubmission<'open'>();
  const collateralId = useId();

  const openAccount = async (): Promise<void> => {
    if (!wallet.entityId || !wallet.signerId || !targetId) return;
    if (!canOpen) return;
    await submit('open', async () => {
      if (meta.verified !== true) throw new Error('The network has not confirmed this currency yet. Try again in a moment.');
      const creditAmount = creditText.trim() ? parseAmount(creditText, meta.decimals) : 0n;
      // Same optional policy the SvelteKit hub onboarding attaches: the hub tops up
      // collateral on its own once the soft limit is crossed, up to the hard limit.
      let rebalancePolicy: { r2cRequestSoftLimit: bigint; hardLimit: bigint; maxAcceptableFee: bigint } | null = null;
      if (autoCollateral && verifiedHub) {
        const r2cRequestSoftLimit = parseAmount(limits.soft || '0', meta.decimals);
        const hardLimit = parseAmount(limits.hard || '0', meta.decimals);
        const maxAcceptableFee = parseAmount(limits.fee || '0', meta.decimals);
        if (r2cRequestSoftLimit <= 0n || hardLimit < r2cRequestSoftLimit || maxAcceptableFee < 0n)
          throw new Error('The soft limit must be above zero and not above the hard limit.');
        rebalancePolicy = { r2cRequestSoftLimit, hardLimit, maxAcceptableFee };
      }
      const adapter = requireAdapter();
      // The wallet host may already be opening its first hub Account; a second
      // open for the same pair would only be rejected by the Entity.
      const env = getEmbeddedEnv();
      const feedback = openingFeedback(mountedRef, wallet.entityId, onClose, adapter, env);
      if (env) {
        await prepareAccountRoutes(await getXLN(), env, [targetId]);
      }
      // Directory rows are discovery hints. Recheck the signed role after route
      // preparation because the opening credit depends on it.
      const summaries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities', { entityId: targetId });
      if (!mountedRef.current) return;
      if (!feedback.current() || !useApp.getState().commandReady)
        throw new Error('The wallet changed meanwhile. Open this form again.');
      const peer = summaries.find(row => row.entityId.toLowerCase() === targetId);
      if (
        (invitation && getJurisdictionIdentityRef(peer?.jurisdiction) !== invitation.jurisdictionId) ||
        peer?.isHub !== verifiedHub ||
        !sameJurisdictionIdentity(jurisdiction, peer.jurisdiction) ||
        knownHubRole(targetId, summaries) !== verifiedHub
      ) {
        throw new Error('Their profile changed meanwhile. Check it and try again.');
      }
      const disputeConfig = defaultAccountDisputeConfig();
      if (env && accountOpenedOrPending(env, wallet.entityId, targetId)) {
        feedback.finish('This account is already open or being opened.');
        return;
      }
      if (verifiedHub) {
        const customUsdMinor = resolveOpeningUsdCreditLimitMinor({
          useDefaults,
          creditAmount,
          decimals: meta.decimals,
          usdMicrosPerUnit: hasDollarRate(selectedTokenId) ? getTokenUsdMicros(selectedTokenId) : null,
        });
        await sendEntityTxs(
          wallet.entityId,
          wallet.signerId,
          buildVerifiedHubOpeningTxs({
            hubEntityId: targetId,
            primaryTokenId: selectedTokenId,
            primaryCreditAmount: creditAmount,
            extendMultiAssetDefaults: useDefaults,
            disputeConfig,
            rebalancePolicy,
            otherAssetLimits: autoCollateral ? policy : null,
            usdCreditLimitMinor: customUsdMinor,
            maxRebalanceFeeBps: autoCollateral ? DEFAULT_MAX_REBALANCE_FEE_BPS : 0,
          }),
          { expectedAdapter: adapter },
        );
      } else {
        await sendEntityTxs(
          wallet.entityId,
          wallet.signerId,
          [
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
          ],
          { expectedAdapter: adapter },
        );
      }
      feedback.finish('Sent. The account opens when the other side agrees.');
    });
  };

  const chooseTarget = (id: string): void => {
    counterparty.setTargetId(id);
    terms.resetForTarget();
  };

  const retryInvitation = (): void => {
    terms.keepOnRetry();
    counterparty.refresh();
  };

  if (invitationIssue) {
    return <Sheet title="Account invitation" onClose={onClose}><p role="alert">{invitationIssue}</p></Sheet>;
  }
  return (
    <Sheet title="Open account" onClose={onClose}>
      <OpeningCounterparty
        wallet={wallet}
        peer={counterparty}
        busy={busy !== null}
        chooseTarget={chooseTarget}
        retryInvitation={retryInvitation}
      />
      <OpeningTerms terms={terms} busy={busy !== null} collateralId={collateralId} />
      <div className="sheet-footer">
        <button
          type="button"
          className="btn primary"
          disabled={!commandReady || !canOpen || meta.verified !== true || busy !== null}
          onClick={() => void openAccount()}
          data-testid="open-account-submit"
        >
          {busy ? 'Opening…' : 'Open account'}
        </button>
      </div>
    </Sheet>
  );
}
