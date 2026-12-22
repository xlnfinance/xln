import type { Profile, RuntimeAdapterEntitySummary } from '@xln/core/node/api/public/runtime-module';

import { getEmbeddedEnv } from '../adapter';

const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();

export function gossipProfile(entityId: string): Profile | null {
	const env = getEmbeddedEnv();
	const profile = env?.gossip?.getProfile?.(normalizeId(entityId));
	return profile ?? null;
}

/**
 * Whether an entity is a hub. The committed role decides for an entity we host:
 * only its summary carries a signer. For others it is the verified gossip
 * profile, or in remote mode the summary the runtime built from one. `null`
 * means the network has told us nothing, which is not the same as "not a hub".
 */
export function knownHubRole(entityId: string, summaries: readonly RuntimeAdapterEntitySummary[]): boolean | null {
	const id = normalizeId(entityId);
	const known = summaries.filter(entry => normalizeId(entry.entityId) === id && typeof entry.isHub === 'boolean');
	const committed = known.find(entry => entry.signerId);
	const profile = committed ? null : gossipProfile(id);
	if (profile) return profile.metadata?.isHub === true;
	return (committed ?? known[0])?.isHub ?? null;
}
