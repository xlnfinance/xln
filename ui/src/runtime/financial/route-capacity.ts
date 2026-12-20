import type { HubDirectoryEntry } from '$lib/utils/onboarding/hub-directory';
import { isUnknownRecord } from '$lib/utils/boundary/index';
import { VALUELESS_CHAIN_IDS } from '@xln/core/jurisdiction/adapter/chain-ids';
import { getJurisdictionStackId } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import type { DerivedDelta } from '@xln/core/node/api/public/runtime-module';
import type { deriveDelta } from '@xln/core/account/utils';

export const HUB_SAMPLE_MS = 60_000;
export type HubSample = { at: number; derived: DerivedDelta };
const atoms = (value: unknown): value is string => typeof value === 'string' && /^(0|-?[1-9][0-9]{0,154})$/.test(value);

/** Gross public estimates only. Neither holds nor allowances are part of a hub listing. */
export function hubSamples(
	hubs: readonly HubDirectoryEntry[], stack: string, token: number, decimals: number,
	derive: typeof deriveDelta, now = Date.now(),
) {
	const samples = new Map<string, HubSample>();
	if (!stack || token !== 1 || !Number.isInteger(decimals) || decimals < 0 || decimals > 77) return samples;
	const peers = hubs.filter(hub => hub.online && hub.operator && hub.chainId && VALUELESS_CHAIN_IDS.has(hub.chainId)
		&& hub.depositoryAddress && getJurisdictionStackId(hub) === stack);
	const ids = new Set(peers.map(hub => hub.entityId));
	const step = 100n * 10n ** BigInt(decimals);
	for (const { entityId, links } of peers) {
		if (!links || links.length > peers.length) continue;
		for (const row of links) {
			if (!isUnknownRecord(row)) continue;
			const { counterpartyId: peer, tokenId, asOfMs, ondelta, offdelta, collateral, leftCreditLimit, rightCreditLimit } = row;
			if (typeof peer !== 'string' || !ids.has(peer) || peer === entityId || tokenId !== token || row['decimals'] !== decimals
				|| typeof asOfMs !== 'number' || !Number.isSafeInteger(asOfMs) || asOfMs > now + 5_000 || now - asOfMs >= HUB_SAMPLE_MS
				|| !atoms(ondelta) || !atoms(offdelta) || BigInt(offdelta) % step !== 0n
				|| !atoms(collateral) || !atoms(leftCreditLimit) || !atoms(rightCreditLimit)) continue;
			try {
				const derived = derive({
					tokenId: token, ondelta: BigInt(ondelta), offdelta: BigInt(offdelta), collateral: BigInt(collateral),
					leftCreditLimit: BigInt(leftCreditLimit), rightCreditLimit: BigInt(rightCreditLimit),
					leftHold: 0n, rightHold: 0n, leftAllowance: 0n, rightAllowance: 0n,
				}, entityId < peer);
				samples.set(entityId + '>' + peer, { at: asOfMs, derived });
			} catch {
				// An out-of-range public hint must never interrupt a signed payment.
				continue;
			}
		}
	}
	return samples;
}
