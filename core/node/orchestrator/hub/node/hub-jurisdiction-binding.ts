import type { JAdapter } from '../../../../jurisdiction/adapter/types';
import { attachManagedJurisdiction } from '../../mesh/attach-jurisdiction';
import {
  getJurisdictionIdentityRef,
  isJurisdictionStackRef,
} from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { getEntityJAdapter } from '../../../../runtime';
import { getLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { normalizeJurisdictionDisplayName } from '../hub-visible-profiles';

const normalizeJurisdictionName = (value: unknown): string =>
  normalizeJurisdictionDisplayName(value).trim().toLowerCase();

const resolveJReplicaForJurisdictionName = (
  env: RuntimeReplica,
  jurisdictionName: string,
): { name: string; replica: JReplica } | null => {
  return resolveJReplicaForJurisdictionIdentity(env, { name: jurisdictionName });
};

const resolveJReplicaForJurisdictionIdentity = (
  env: RuntimeReplica,
  jurisdiction: unknown,
): { name: string; replica: JReplica } | null => {
  const explicitRef = isJurisdictionStackRef(jurisdiction) ? String(jurisdiction).trim().toLowerCase() : '';
  const targetRef = explicitRef || getJurisdictionIdentityRef(jurisdiction);
  const targetName = normalizeJurisdictionName(typeof jurisdiction === 'string'
    ? jurisdiction
    : (jurisdiction as { name?: unknown; jurisdictionName?: unknown } | null | undefined)?.name ||
      (jurisdiction as { jurisdictionName?: unknown } | null | undefined)?.jurisdictionName);
  if (!targetRef && !targetName) return null;
  for (const [name, replica] of env.state.jReplicas?.entries?.() || []) {
    const candidate = { ...replica, name: replica?.name || name };
    if (targetRef) {
      if (getJurisdictionIdentityRef(candidate) === targetRef) return { name, replica };
      continue;
    }
    if (targetName && normalizeJurisdictionName(candidate.name || name) === targetName) {
      return { name, replica };
    }
  }
  return null;
};

export const hasLiveJAdapterForJurisdiction = (env: RuntimeReplica, jurisdictionName: string): boolean =>
  Boolean(getLiveJAdapter(env, resolveJReplicaForJurisdictionName(env, jurisdictionName)?.name ?? ''));

export const attachValidatedJurisdictionAdapter = (env: RuntimeReplica, jadapter: JAdapter, rpcUrl: string): void =>
  attachManagedJurisdiction('HUB', env, jadapter, rpcUrl);

/** Non-local entities have no local binding: /api/debug/reserve callers must pass their exact jurisdiction stack ref. */
export const requireJAdapterForDebugReserve = (
  env: RuntimeReplica,
  entityId: string,
  jurisdictionRef: string,
): JAdapter => {
  const explicitJurisdiction = String(jurisdictionRef || '').trim();
  if (explicitJurisdiction) {
    if (!isJurisdictionStackRef(explicitJurisdiction)) {
      throw new Error(`DEBUG_RESERVE_JURISDICTION_REF_INVALID: entity=${entityId} jurisdiction=${explicitJurisdiction}`);
    }
    const resolved = resolveJReplicaForJurisdictionIdentity(env, explicitJurisdiction);
    const adapter = resolved ? getLiveJAdapter(env, resolved.name) : undefined;
    if (!adapter) {
      throw new Error(`DEBUG_RESERVE_JURISDICTION_UNAVAILABLE: entity=${entityId} jurisdiction=${explicitJurisdiction}`);
    }
    return adapter;
  }
  const entityAdapter = getEntityJAdapter(env, entityId);
  if (!entityAdapter) throw new Error(`DEBUG_RESERVE_JADAPTER_MISSING: entity=${entityId}`);
  return entityAdapter;
};
