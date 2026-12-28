import { readSavedCollateralPolicy } from '@xln/frontend/lib/utils/onboarding/onboardingPreferences';
import {
  hubDirectoryLabel,
  loadHubDirectory,
  type HubDirectoryEntry,
} from '@xln/frontend/lib/utils/onboarding/hub-directory';
import type { HubInvitation } from '../../screens/invoice-checkout';
import { getJurisdictionIdentityRef, sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { DEFAULT_MAX_REBALANCE_FEE_BPS } from '@xln/core/account/credit-policy/types';
import { getTokenUsdMicros, wholeUsdToTokenAmount } from '@xln/core/jurisdiction/machine/config/usd-reference-rate';
import type { TokenId } from '@xln/core/protocol/units';
import { openingCreditUsd } from '../../runtime/wallet-setup';
import { buildVerifiedHubOpeningTxs, openingAssetScope, resolveOpeningUsdCreditLimitMinor } from '../../runtime/financial/hub-opening';
import { useEffect, useRef, useState } from 'react';
import { Sheet } from '../Sheet';
import { useApp } from '../../runtime/store';
import { sendEntityTxs } from '../../runtime/tx';
import { defaultAccountDisputeConfig } from '@xln/core/account/config/dispute-config';
import { gossipProfile, knownHubRole } from '../../runtime/financial/roles';
import { automaticCollateralNote, collateralPolicyInputs, expectedHubFee } from '../../runtime/financial/collateral-policy';
import { hasDollarRate } from '../../runtime/financial/prices';
import { formatMoney, parseAmount, shortId, amountInputText, signableAmount } from '../../runtime/format';
import { useStartToken, getTokenMeta } from '../../runtime/token-meta';
import type { AccountView, WalletView } from '../../runtime/views';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import { useAdapterRead, useSubmission } from '../../runtime/hooks';
import { getAdapter, getEmbeddedEnv, requireAdapter } from '../../runtime/adapter';
import { resolveSiteBase } from '../../runtime/http';
import { accountOpenedOrPending } from '../../runtime/hosted';
import { prepareAccountRoutes } from '../../runtime/account-routes';
import { getXLN } from '../../runtime/xln-loader';
import { entityChoice } from '../choices';
import { Loading } from '../Loading';
import { Picker, type Choice } from '../Picker';

/** Why a counterparty this wallet already has an Account with cannot be opened. */
export function existingAccountNote(account: Pick<AccountView, 'label' | 'disputed' | 'dispute'>): string {
  if (account.dispute === 'closed') {
    return (
      `Your account with ${account.label} was closed after a dispute and cannot be opened again. ` +
      'Your money from it went to your reserve. Anything still owed to you is under Debts in Assets. ' +
      'Choose another hub or person.'
    );
  }
  if (account.disputed) {
    return `Your account with ${account.label} is in a dispute. Open it from Home to follow the dispute, or choose another hub or person.`;
  }
  return `You already have an account with ${account.label}. Open it from Home.`;
}

/** Routing fee, swap fee and jurisdiction, straight off the signed profile. */
const counterpartyTerms = (id: string): string => {
  const metadata = gossipProfile(id)?.metadata;
  if (!metadata) return 'fees not published yet';
  const parts: string[] = [];
  if (Number.isFinite(metadata.routingFeePPM))
    parts.push(`${metadata.routingFeePPM / 10_000}% fee to route a payment`);
  if (Number.isSafeInteger(metadata.swapTakerFeeBps))
    parts.push(`${Number(metadata.swapTakerFeeBps) / 100}% fee per swap`);
  const jurisdiction = String(metadata.jurisdiction?.name || '').trim();
  if (jurisdiction) parts.push(`on ${jurisdiction}`);
  return parts.length > 0 ? parts.join(' · ') : 'fees not published yet';
};

/** Everybody on this network with whom an Account can be opened, the hubs of this site first. */
export function accountCandidates(wallet: WalletView, hubs: ReadonlyMap<string, HubDirectoryEntry>): Choice<string>[] {
  const jurisdiction = wallet.frame?.activeEntity?.core.config.jurisdiction;
  const existing = new Map(wallet.accounts.map(account => [account.counterpartyId, account]));
  const known = wallet.summaries
    .filter(summary => sameJurisdictionIdentity(jurisdiction, summary.jurisdiction))
    .map(summary => summary.entityId.toLowerCase());
  return [...new Set([...hubs.keys(), ...known])]
    // A closed Account stays in the list with its reason: a counterparty that only disappears looks like a fault.
    .filter(id => id && id !== wallet.entityId && (!existing.has(id) || existing.get(id)?.dispute === 'closed'))
    .sort(
      (a, b) =>
        Number(existing.has(a)) - Number(existing.has(b)) ||
        Number(hubs.get(a)?.online === false) - Number(hubs.get(b)?.online === false),
    )
    .map(id => {
      const hub = hubs.get(id);
      const terms = existing.has(id) ? 'Closed after a dispute, cannot be opened again' : counterpartyTerms(id);
      const note = hub ? `${hubDirectoryLabel(hub)} · ${terms}` : terms;
      return entityChoice(
        { entityId: id, label: hub?.name || wallet.names.get(id) || 'No name', isHub: hub !== undefined || wallet.hubs.has(id) },
        // The label of such a hub begins with "Offline", which is the reason.
        { note, fact: shortId(id), refused: hub?.online === false ? note : undefined },
      );
    });
}

export function hubInvitationIssue(invitation: HubInvitation, wallet: WalletView) {
  const { targetEntityId, jurisdictionId } = invitation;
  if (targetEntityId === wallet.entityId) return 'This is your own invitation. Open it in a different wallet.';
  const core = wallet.frame?.activeEntity?.core;
  if (core?.entityId.toLowerCase() !== wallet.entityId || getJurisdictionIdentityRef(core.config.jurisdiction) !== jurisdictionId)
    return 'This invitation is for another network. Switch to that network and open the link again.';
  return null;
}

/** Only the adapter can confirm the invited hub. The directory adds availability and defaults. */
export function reviewInvitedHub(
  invitation: HubInvitation,
  directory: readonly HubDirectoryEntry[] | null | undefined,
  summaries: readonly RuntimeAdapterEntitySummary[] | null,
) {
  const { targetEntityId, jurisdictionId } = invitation;
  const entries = directory?.filter(row => row.entityId.toLowerCase() === targetEntityId);
  const listed = entries?.find(row => getJurisdictionIdentityRef(row) === jurisdictionId);
  const peer = summaries?.find(row => row.entityId.toLowerCase() === targetEntityId);
  const warning = directory === undefined ? 'The directory is unavailable. Check with the hub that it is online.'
    : directory && !listed ? 'This hub is outside the public directory. Check its Entity ID with the hub.' : '';
  let problem = '';
  if (entries?.length && !listed)
    problem = 'The directory does not confirm this network for the invited hub.';
  else if (summaries && !peer) problem = 'The wallet could not find this hub profile.';
  else if (peer && getJurisdictionIdentityRef(peer.jurisdiction) !== jurisdictionId)
    problem = 'The profile is on another network or its network is unknown.';
  else if (peer && (peer.isHub !== true || knownHubRole(targetEntityId, summaries ?? []) !== true))
    problem = 'The profile does not confirm the hub role.';
  const ready = !problem && !!peer && directory !== null && listed?.online !== false;
  return { warning, problem, ready, defaults: ready && !!listed };
}

/** Match wallet setup for both invitations and manual openings. Only the site's hubs get all currencies. */
export function listedHubCredit(hub: HubDirectoryEntry | undefined, tokenId: TokenId) {
  const credit = hub ? wholeUsdToTokenAmount(tokenId, BigInt(openingCreditUsd(hub))) : 0n;
  return { credit, multiAssetCredit: hub?.operator ? credit : 0n };
}

export function OpenAccountSheet({ wallet, invitation, onClose }: {
  wallet: WalletView;
  invitation?: HubInvitation | null;
  onClose: () => void;
}) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const commandReady = useApp(s => s.commandReady);
  const toast = useApp(s => s.toast);
  const selectedTokenId = useStartToken(wallet);
  const [manualTarget, setTargetId] = useState('');
  const targetId = invitation?.targetEntityId ?? manualTarget;
  const [directory, setDirectory] = useState<HubDirectoryEntry[] | null | undefined>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setDirectory(null);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
    void loadHubDirectory(resolveSiteBase(), signal).then(
      entries => {
        if (!controller.signal.aborted) setDirectory(entries);
      },
      () => {
        if (!controller.signal.aborted) setDirectory(undefined);
      },
    );
    return () => controller.abort();
  }, [attempt]);
  const peerRead = useAdapterRead<RuntimeAdapterEntitySummary[]>(
    /^0x[0-9a-f]{64}$/.test(targetId) ? 'entities' : null,
    { entityId: targetId },
  );
  const target = peerRead.data?.find(summary => summary.entityId.toLowerCase() === targetId);
  const verifiedHub = target?.isHub === true;
  const [typedCredit, setTypedCredit] = useState<string | null>(null);
  const [extendAllAssets, setExtendAllAssets] = useState(true);
  const [policy] = useState(readSavedCollateralPolicy);
  const [chosenCollateral, setAutoCollateral] = useState<boolean | null>(null);
  const [edited, setEdited] = useState<Partial<ReturnType<typeof collateralPolicyInputs>>>({});
  const { busy, submit } = useSubmission<'open'>();
  const meta = getTokenMeta(selectedTokenId);
  const existing = new Map(wallet.accounts.map(account => [account.counterpartyId, account]));
  const existingTarget = existing.get(targetId);
  const jurisdiction = wallet.frame?.activeEntity?.core.config.jurisdiction;
  const hubs = new Map(
    (directory ?? [])
      .filter(entry => sameJurisdictionIdentity(jurisdiction, entry))
      .map(entry => [entry.entityId.toLowerCase(), entry]),
  );
  const review = invitation && reviewInvitedHub(invitation, directory, peerRead.data);
  const listedHub = !review || review.defaults ? hubs.get(targetId) : undefined;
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
  const expectsHub = hubs.has(targetId) || wallet.hubs.has(targetId);
  const offline = hubs.get(targetId)?.online === false;
  const compatibleTarget = sameJurisdictionIdentity(jurisdiction, target?.jurisdiction);
  const invitationIssue = invitation && hubInvitationIssue(invitation, wallet);
  const canOpen =
    (!invitation || (!invitationIssue && review?.ready && verifiedHub)) &&
    compatibleTarget &&
    !offline &&
    (!expectsHub || verifiedHub) &&
    targetId !== wallet.entityId &&
    !existingTarget &&
    directory !== null;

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
      if (env) {
        await prepareAccountRoutes(await getXLN(), env, [targetId]);
      }
      // Directory rows are discovery hints. Recheck the signed role after route
      // preparation because the opening credit depends on it.
      const summaries = await adapter.read<RuntimeAdapterEntitySummary[]>('entities', { entityId: targetId });
      if (getAdapter() !== adapter || getEmbeddedEnv() !== env)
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
      if (
        !mountedRef.current ||
        getAdapter() !== adapter ||
        getEmbeddedEnv() !== env ||
        useApp.getState().activeEntityId !== wallet.entityId ||
        !useApp.getState().commandReady
      ) {
        throw new Error('The wallet changed meanwhile. Open this form again.');
      }
      if (env && accountOpenedOrPending(env, wallet.entityId, targetId)) {
        toast('This account is already open or being opened.');
        onClose();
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
      toast('Sent. The account opens when the other side agrees.');
      onClose();
    });
  };

  const chooseTarget = (id: string): void => {
    setTargetId(id);
    setAutoCollateral(policy.mode === 'autopilot');
    setTypedCredit(null);
  };

  const retryInvitation = (): void => {
    // A successful retry must not silently grant credit or collateral permissions.
    if (review?.ready && !review.defaults) {
      setTypedCredit(creditText);
      setAutoCollateral(autoCollateral);
      setExtendAllAssets(false);
    }
    setDirectory(null);
    setAttempt(n => n + 1);
    peerRead.refresh();
  };

  if (invitationIssue) {
    return <Sheet title="Account invitation" onClose={onClose}><p role="alert">{invitationIssue}</p></Sheet>;
  }
  return (
    <Sheet title="Open account" onClose={onClose}>
      {invitation ? (
        <div className="field" data-testid="open-account-invitation">
          <strong>{target?.label || hubs.get(targetId)?.name || 'Hub'} · {wallet.jurisdiction}</strong>
          <span className="mono" style={{ overflowWrap: 'anywhere' }}>{targetId}</span>
          <p className="note">{counterpartyTerms(targetId)}</p>
          <p className="note">Review this hub and your credit limit. Press Open account to send a request from {wallet.name}.</p>
          {directory === null && <Loading label="Checking hub availability…" />}
          {review?.warning && <p className="note" role="alert">{review.warning}</p>}
          {review?.problem && <p className="note" role="alert">{review.problem}</p>}
          {(review?.warning || review?.problem || peerRead.error || offline) && (
            <button type="button" className="btn sm" disabled={directory === null || busy !== null}
              onClick={retryInvitation}>Check again</button>
          )}
        </div>
      ) : (
        <>
          <div className="field">
            <span className="field-label">Hub or person</span>
            {directory === undefined && (
              <span className="note" role="status">
                Hub availability unknown. Showing local profiles.
              </span>
            )}
            <Picker
              label="Hub or person"
              testId="open-account-choice"
              choices={accountCandidates(wallet, hubs)}
              value={targetId || null}
              onChange={chooseTarget}
              disabled={busy !== null}
              placeholder="Choose a hub or a person"
            />
            {directory === null && <Loading label="Checking hub availability…" />}
          </div>
          <div className="field">
            <input
              className="input mono"
              aria-label="Entity ID"
              placeholder="or paste an entity id, 0x…"
              value={targetId}
              disabled={busy !== null}
              onChange={event => chooseTarget(event.target.value.trim().toLowerCase())}
              spellCheck={false}
              data-testid="open-account-target"
            />
          </div>
        </>
      )}
      {peerRead.loading ? (
        <Loading size="line" label="Checking the profile…" />
      ) : null}
      {peerRead.error ? (
        <p className="note" role="alert">
          {peerRead.error}
        </p>
      ) : null}
      {existingTarget ? (
        <p className="note" role="alert" data-testid="open-account-existing">
          {existingAccountNote(existingTarget)}
        </p>
      ) : offline ? (
        <p className="note" role="alert">
          This hub is offline.
        </p>
      ) : invitation ? null : target && expectsHub && !verifiedHub ? (
        <p className="note" role="alert">
          This site lists it as a hub, but its own signed profile does not say so.
        </p>
      ) : targetId && !compatibleTarget && !peerRead.loading && !peerRead.error ? (
        <p className="note" role="alert">
          It is on another network, or its network is unknown. Choose one on the network of this wallet.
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
              disabled={busy !== null || !eligible}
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
              disabled={busy !== null}
              onChange={event => setAutoCollateral(event.target.checked)}
              data-testid="open-auto-collateral"
            />
          </label>
          {autoCollateral ? (
            <div className="fade-in">
              <div className="field-row" style={{ marginTop: 8 }}>
                <label className="field" style={{ flex: 1 }}>
                  <span className="field-label">Soft limit</span>
                  <input
                    className="input"
                    placeholder="Soft limit"
                    inputMode="decimal"
                    value={limits.soft}
                    onChange={event => setEdited(current => ({ ...current, soft: event.target.value }))}
                  />
                </label>
                <label className="field" style={{ flex: 1 }}>
                  <span className="field-label">Hard limit</span>
                  <input
                    className="input"
                    placeholder="Hard limit"
                    inputMode="decimal"
                    value={limits.hard}
                    onChange={event => setEdited(current => ({ ...current, hard: event.target.value }))}
                  />
                </label>
                <label className="field" style={{ flex: 1 }}>
                  <span className="field-label">Max fee</span>
                  <input
                    className="input"
                    placeholder="Max fee"
                    inputMode="decimal"
                    value={limits.fee}
                    onChange={event => setEdited(current => ({ ...current, fee: event.target.value }))}
                  />
                </label>
              </div>
              <p className="note">
                The hub takes its fee for each automatic request without asking you again. The fee stays below 0.5% in
                every currency, Jurisdiction fee included. These three limits are in {meta.symbol}.
                {useDefaults && ' The other main currencies take the limits you chose when you set up this wallet.'}
              </p>
              {collateralNote && <p className="note" data-testid="open-collateral-range">{collateralNote}</p>}
            </div>
          ) : null}
        </div>
      ) : null}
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
