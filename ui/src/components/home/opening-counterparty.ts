import { useEffect, useState } from 'react';
import { getJurisdictionIdentityRef, sameJurisdictionIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import type { RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';
import {
  hubDirectoryLabel,
  loadHubDirectory,
  type HubDirectoryEntry,
} from '@xln/frontend/lib/utils/onboarding/hub-directory';
import { gossipProfile, knownHubRole } from '../../runtime/financial/roles';
import { shortId } from '../../runtime/format';
import { useAdapterRead } from '../../runtime/hooks';
import { resolveSiteBase } from '../../runtime/http';
import type { AccountView, WalletView } from '../../runtime/views';
import type { HubInvitation } from '../../screens/invoice-checkout';
import { entityChoice } from '../choices';
import type { Choice } from '../Picker';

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
export const counterpartyTerms = (id: string): string => {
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

/** An invitation pins the target. Manual selection and invitations use the same profile checks. */
export function useOpeningCounterparty(wallet: WalletView, invitation?: HubInvitation | null) {
  const [manualTarget, setTargetId] = useState('');
  const targetId = invitation?.targetEntityId ?? manualTarget;
  // null means the lookup is pending. An unavailable directory leaves only the profile to check.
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

  const refresh = (): void => {
    setDirectory(null);
    setAttempt(n => n + 1);
    peerRead.refresh();
  };

  return {
    targetId, setTargetId, target, peerRead, refresh,
    directory, hubs, listedHub, existingTarget, verifiedHub, expectsHub, offline,
    jurisdiction, compatibleTarget, invitation, invitationIssue, review, canOpen,
  };
}

export type OpeningPeer = ReturnType<typeof useOpeningCounterparty>;
