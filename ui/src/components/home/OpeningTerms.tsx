import { useId, useState } from 'react';
import { DEFAULT_MAX_REBALANCE_FEE_BPS } from '@xln/core/account/credit-policy/types';
import { wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { TokenId } from '@xln/core/protocol/units';
import type { HubDirectoryEntry } from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { readSavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import { automaticCollateralNote, collateralPolicyInputs, expectedHubFee } from '../../runtime/financial/collateral-policy';
import { openingAssetScope } from '../../runtime/financial/hub-opening';
import { hasDollarRate } from '../../runtime/financial/prices';
import { gossipProfile } from '../../runtime/financial/roles';
import { amountInputText, formatMoney, signableAmount } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import { openingCreditUsd } from '../../runtime/wallet-setup';
import type { OpeningPeer } from './opening-counterparty';

/** Match wallet setup for both invitations and manual openings. Only the site's hubs get all currencies. */
export function listedHubCredit(hub: HubDirectoryEntry | undefined, tokenId: TokenId) {
  const credit = hub ? wholeUsdToTokenAmount(tokenId, BigInt(openingCreditUsd(hub))) : 0n;
  return { credit, multiAssetCredit: hub?.operator ? credit : 0n };
}

export function useOpeningTerms(
  selectedTokenId: TokenId,
  peer: Pick<OpeningPeer, 'targetId' | 'target' | 'verifiedHub' | 'review' | 'listedHub' | 'invitation'>,
) {
  const { targetId, target, verifiedHub, review, listedHub, invitation } = peer;
  const [typedCredit, setTypedCredit] = useState<string | null>(null);
  const [extendAllAssets, setExtendAllAssets] = useState(true);
  const [policy] = useState(readSavedCollateralPolicy);
  const [chosenCollateral, setAutoCollateral] = useState<boolean | null>(null);
  const [edited, setEdited] = useState<Partial<ReturnType<typeof collateralPolicyInputs>>>({});
  const meta = getTokenMeta(selectedTokenId);
  const autoCollateral = chosenCollateral ?? ((!review || !!listedHub) && policy.mode === 'autopilot');
  // Dollars on this device, token units in the signed Account: derived on render, since the catalog loads late.
  const limits = { ...collateralPolicyInputs(policy, selectedTokenId, meta.decimals), ...edited };
  const { credit, multiAssetCredit } = listedHubCredit(
    verifiedHub && hasDollarRate(selectedTokenId) ? listedHub : undefined, selectedTokenId,
  );
  const creditText = typedCredit ?? (target && (!review || listedHub) ? amountInputText(credit, meta.decimals) : '');
  const { eligible, useDefaults } = openingAssetScope(signableAmount(creditText, meta), multiAssetCredit, extendAllAssets);
  const softLimit = signableAmount(limits.soft, meta);
  const hardLimit = signableAmount(limits.hard, meta);
  // An empty field is signed as no fee at all.
  const maxFee = limits.fee.trim() ? signableAmount(limits.fee, meta) : 0n;
  // Half-typed limits, or an asset without a dollar rate, have nothing to say yet.
  const collateralNote = softLimit === null || hardLimit === null || maxFee === null || !hasDollarRate(selectedTokenId) ? null
    : softLimit === hardLimit ? 'With equal limits your wallet never asks by itself. Make the hard limit larger than the soft one.'
    : automaticCollateralNote(
        expectedHubFee(selectedTokenId, gossipProfile(targetId)?.metadata?.rebalanceLiquidityFeeBps),
        { softLimit, maxFee, maxFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS },
        amount => `${formatMoney(amount, meta.decimals)} ${meta.symbol}`,
      );

  const resetForTarget = (): void => {
    setAutoCollateral(policy.mode === 'autopilot');
    setTypedCredit(null);
  };

  const keepOnRetry = (): void => {
    // A successful retry must not silently grant credit or collateral permissions.
    if (review?.ready && !review.defaults) {
      setTypedCredit(creditText);
      setAutoCollateral(autoCollateral);
      setExtendAllAssets(false);
    }
  };

  return {
    meta, policy, limits, creditText, autoCollateral, useDefaults, resetForTarget, keepOnRetry,
    verifiedHub, invitation, listedHub, eligible, collateralNote,
    setTypedCredit, setExtendAllAssets, setAutoCollateral, setEdited,
  };
}

type Props = {
  terms: ReturnType<typeof useOpeningTerms>;
  busy: boolean;
  collateralId: string;
};

export function OpeningTerms({ terms, busy, collateralId }: Props) {
  const creditId = useId();
  const {
    meta, limits, creditText, autoCollateral, useDefaults,
    verifiedHub, invitation, listedHub, eligible, collateralNote,
    setTypedCredit, setExtendAllAssets, setAutoCollateral, setEdited,
  } = terms;
  return (
    <>
      <div className="field">
        <label className="field-label" htmlFor={creditId}>Credit line you extend · optional</label>
        <div className="field-row">
          <input
            id={creditId}
            className="input"
            placeholder="0.00"
            inputMode="decimal"
            value={creditText}
            disabled={busy}
            onChange={event => setTypedCredit(event.target.value)}
            data-testid="open-account-credit"
          />
          <span className="muted">{meta.symbol}</span>
        </div>
        <p className="note">They may owe you up to this amount, so they can pay you without locking money first.</p>
        {verifiedHub && meta.verified === true && signableAmount(creditText, meta) === null ? (
          <p className="note" role="status" data-testid="open-account-no-credit">
            {invitation || listedHub ? '' : 'This hub is not on the list of this network, so no limit is filled in for you. '}
            Without a limit nobody can pay you through this hub until it adds collateral or you set one.
          </p>
        ) : null}
        {meta.verified !== true ? (
          <p className="note" role="alert">
            The network has not confirmed this currency yet. Try again in a moment.
          </p>
        ) : null}
      </div>
      {verifiedHub && listedHub?.operator ? (
        <div className="field">
          <label className="setting" style={{ padding: '6px 0', cursor: 'pointer' }}>
            <span className="t">Let this hub owe you up to $50,000 in all its main currencies together</span>
            <input
              type="checkbox"
              checked={useDefaults}
              disabled={busy || !eligible}
              onChange={event => setExtendAllAssets(event.target.checked)}
              data-testid="open-multi-asset-defaults"
            />
          </label>
        </div>
      ) : null}
      {verifiedHub ? (
        <div className="field">
          <label className="setting" style={{ padding: '6px 0', cursor: 'pointer' }}>
            <span className="t">Automatic collateral from the hub, for a fee below 0.5%</span>
            <input
              type="checkbox"
              checked={autoCollateral}
              disabled={busy}
              onChange={event => setAutoCollateral(event.target.checked)}
              data-testid="open-auto-collateral"
            />
          </label>
          {autoCollateral ? (
            <div className="fade-in">
              <div className="field-row" style={{ marginTop: 8, alignItems: 'start', flexWrap: 'wrap' }}>
                {(['soft', 'hard', 'fee'] as const).map(key => (
                  <label key={key} style={{ flex: '1 1 105px', minWidth: 0 }}>
                    <span className="field-label">
                      {{ soft: 'Soft limit', hard: 'Hard limit', fee: 'Max fee' }[key]} ({meta.symbol})
                    </span>
                    <input
                      className="input"
                      inputMode="decimal"
                      aria-describedby={collateralId}
                      value={limits[key]}
                      disabled={busy}
                      onChange={event => {
                        const value = event.currentTarget.value;
                        setEdited(current => ({ ...current, [key]: value }));
                      }}
                    />
                  </label>
                ))}
              </div>
              <div id={collateralId}>
                <p className="note">
                  The hub takes its fee for each automatic request without asking you again. The fee stays below 0.5% in
                  every currency, Jurisdiction fee included. These three limits are in {meta.symbol}.
                  {useDefaults && ' The other main currencies take the limits you chose when you set up this wallet.'}
                </p>
                {collateralNote && <p className="note" data-testid="open-collateral-range">{collateralNote}</p>}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
