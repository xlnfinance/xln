import { MAX_PROFILE_ADVERTISED_ACCOUNTS } from '../../../entity/profile/profile-descriptor';
import { VALUELESS_CHAIN_IDS } from '../../../jurisdiction/adapter/chain-ids';
import { getJurisdictionIdentityRef } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { INT512_MAX, INT512_MIN, UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { isValidEntityId } from '../../../protocol/identity';
import { HUB_MESH_TOKEN_ID } from './mesh-common';
import type { HubChild } from '../orchestrator-types';
import type { HubPairHealth } from '../hub/node/hub-node-types';
import type { PublicHubDiscoveryHub } from '../hub/public-discovery';

/** Display only. No holds or allowances are disclosed, and offdelta is approximate. */
export type PublicTestnetLink = {
  counterpartyId: string;
  tokenId: number;
  decimals: number;
  collateral: string;
  ondelta: string;
  offdelta: string;
  leftCreditLimit: string;
  rightCreditLimit: string;
  asOfMs: number;
};

export const roundTestnetOffdelta = (amount: bigint, decimals: number): bigint => {
  const step = 100n * 10n ** BigInt(decimals);
  return (amount + (amount < 0n ? -step : step) / 2n) / step * step;
};

const validAmount = (value: string, signed = false): boolean => {
  if (typeof value !== 'string' || value.length > 155 || !/^(0|-?[1-9]\d*)$/.test(value)) return false;
  const n = BigInt(value);
  return signed ? n >= INT512_MIN && n <= INT512_MAX : n >= 0n && n <= UINT256_MAX;
};

const freshSample = (pair: HubPairHealth, stackId: string, now: number) => {
  const sample = pair.testnetLink;
  if (!pair.hasAccount || pair.currentHeight <= 0 || !sample || Object.keys(sample).length !== 7 ||
      sample.stackId !== stackId || typeof sample.frameHash !== 'string' || !/^0x[0-9a-f]{64}$/.test(sample.frameHash) ||
      !Number.isSafeInteger(sample.asOfMs) || sample.asOfMs <= 0 || sample.asOfMs > now || now - sample.asOfMs > 30_000 ||
      !Number.isSafeInteger(sample.decimals) || sample.decimals < 0 || sample.decimals > 255 ||
      !validAmount(pair.grantedByMe) || !validAmount(pair.grantedByPeer) || !validAmount(sample.collateral) ||
      !validAmount(sample.ondelta, true) || !validAmount(sample.offdelta, true)) return undefined;
  const offdelta = BigInt(sample.offdelta);
  return roundTestnetOffdelta(offdelta, sample.decimals) === offdelta ? sample : undefined;
};

/** Both local operators must independently report a public pin on the same committed frame. */
export const attachTestnetLinks = (hubs: PublicHubDiscoveryHub[], children: HubChild[], now: number): void => {
  const owners = new Map<string, { hub: PublicHubDiscoveryHub; stack: string; pairs: Map<string, HubPairHealth> }>();
  for (const hub of hubs) {
    const { entityId: id, runtimeId, metadata: { jurisdiction } } = hub;
    if (!hub.online || hub.roleSource !== 'operator-config' || !isValidEntityId(id) || !runtimeId ||
        !jurisdiction?.chainId || !VALUELESS_CHAIN_IDS.has(jurisdiction.chainId)) continue;
    const stack = getJurisdictionIdentityRef(jurisdiction);
    const matches = children.filter(child => child.lastInfo?.entityId === id);
    const child = matches[0];
    const health = child?.lastHealth;
    const primary = child?.lastInfo?.hubEntities?.filter(entry => entry.primary === true);
    const pairs = health?.mesh?.pairs;
    if (!stack || matches.length !== 1 || child?.lastInfo?.runtimeId !== runtimeId ||
        primary?.length !== 1 || primary[0]?.entityId !== id || getJurisdictionIdentityRef(primary[0]) !== stack ||
        health?.entityId !== id || health.runtimeId !== runtimeId || health.runtime?.halted !== false ||
        !pairs?.length || pairs.length > MAX_PROFILE_ADVERTISED_ACCOUNTS) continue;
    const byPeer = new Map(pairs.map(pair => [pair.counterpartyId, pair]));
    if (byPeer.size !== pairs.length || owners.has(id)) continue;
    owners.set(id, { hub, stack, pairs: byPeer });
  }
  for (const [id, owner] of owners) {
    for (const [peerId, pair] of owner.pairs) {
      const peer = owners.get(peerId);
      if (id >= peerId || peer?.stack !== owner.stack) continue;
      const reverse = peer.pairs.get(id);
      if (!reverse || pair.currentHeight !== reverse.currentHeight ||
          pair.grantedByMe !== reverse.grantedByPeer || pair.grantedByPeer !== reverse.grantedByMe) continue;
      const a = freshSample(pair, owner.stack, now);
      const b = freshSample(reverse, peer.stack, now);
      if (!a || !b || a.frameHash !== b.frameHash || a.decimals !== b.decimals ||
          a.collateral !== b.collateral || a.ondelta !== b.ondelta || a.offdelta !== b.offdelta) continue;
      const link = {
        tokenId: HUB_MESH_TOKEN_ID, decimals: a.decimals, collateral: a.collateral, ondelta: a.ondelta,
        offdelta: a.offdelta, leftCreditLimit: pair.grantedByPeer, rightCreditLimit: pair.grantedByMe,
        asOfMs: Math.min(a.asOfMs, b.asOfMs),
      };
      (owner.hub.links ??= []).push({ counterpartyId: peerId, ...link });
      (peer.hub.links ??= []).push({ counterpartyId: id, ...link });
    }
  }
};
