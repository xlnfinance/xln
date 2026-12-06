/**
 * Pure dispute-wake matching and notification building.
 *
 * Given a DisputeStarted event, decide which registered devices to wake. Only
 * the victim — the counterentity of the dispute — is woken. The starter (event
 * sender) initiated the dispute and needs no wake. An entity cannot be both
 * starter and counterentity, so matching counterentity inherently excludes the
 * starter.
 */

import type {
  DisputeWakeEvent,
  DisputeWakeTarget,
  PushNotificationV1,
  StoredPushRegistration,
} from './types';

export const selectWakeTargets = (
  event: DisputeWakeEvent,
  registrations: readonly StoredPushRegistration[],
): DisputeWakeTarget[] => {
  const starter = String(event.sender || '').toLowerCase();
  const depository = String(event.depositoryAddress || '').toLowerCase();
  if (event.kind === 'board_activated') {
    if (!starter) return [];
    const targets: DisputeWakeTarget[] = [];
    for (const registration of registrations) {
      if (registration.chainId !== event.chainId) continue;
      if (registration.depositoryAddress.toLowerCase() !== depository) continue;
      if (registration.entityId.toLowerCase() === starter) continue;
      targets.push({ registration, event });
    }
    return targets;
  }
  const victim = String(event.counterentity || '').toLowerCase();
  if (!victim || victim === starter) return [];
  const targets: DisputeWakeTarget[] = [];
  for (const registration of registrations) {
    if (registration.chainId !== event.chainId) continue;
    if (registration.depositoryAddress.toLowerCase() !== depository) continue;
    if (registration.entityId.toLowerCase() !== victim) continue;
    targets.push({ registration, event });
  }
  return targets;
};

export const disputeWakeCollapseKey = (event: DisputeWakeEvent): string => {
  if (event.kind === 'board_activated') {
    const registry = String(event.entityRegistryAddress || event.depositoryAddress).toLowerCase();
    return `board:${event.chainId}:${registry}:${String(event.sender).toLowerCase()}:${event.nonce}`;
  }
  return `dispute:${event.chainId}:${String(event.depositoryAddress).toLowerCase()}:${String(event.sender).toLowerCase()}:${String(event.counterentity).toLowerCase()}:${event.nonce}`;
};

export const buildDisputeWakeNotification = (target: DisputeWakeTarget): PushNotificationV1 => {
  const shortStarter = target.event.sender.slice(-6);
  if (target.event.kind === 'board_activated') {
    return {
      token: target.registration.token,
      platform: target.registration.platform,
      title: 'Open xln to refresh counterparty board signature',
      body: `Counterparty …${shortStarter} rotated its board (epoch ${target.event.nonce}). Open xln to refresh signatures before the 7-day grace expires.`,
      data: {
        kind: 'board_activated_wake',
        chainId: String(target.event.chainId),
        depository: String(target.event.depositoryAddress).toLowerCase(),
        ...(target.event.entityRegistryAddress
          ? { entityRegistry: target.event.entityRegistryAddress.toLowerCase() }
          : {}),
        entityId: target.registration.entityId.toLowerCase(),
        counterparty: target.event.sender.toLowerCase(),
        boardEpoch: String(target.event.nonce),
        url: 'xln://wallet',
      },
      collapseKey: disputeWakeCollapseKey(target.event),
    };
  }
  return {
    token: target.registration.token,
    platform: target.registration.platform,
    title: 'Open xln to protect your account',
    body: `A dispute was opened against your account by …${shortStarter}. Open xln, sync, and respond before the window closes.`,
    data: {
      kind: 'dispute_wake',
      chainId: String(target.event.chainId),
      depository: String(target.event.depositoryAddress).toLowerCase(),
      entityId: target.registration.entityId.toLowerCase(),
      counterparty: target.event.sender.toLowerCase(),
      nonce: String(target.event.nonce),
      url: 'xln://wallet',
    },
    collapseKey: disputeWakeCollapseKey(target.event),
  };
};
