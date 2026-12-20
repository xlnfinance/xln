import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import type { ConsensusConfig, EntityReplica, JurisdictionConfig } from '../../../entity/types';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { TokenId } from '../../../protocol/units';
import { firstUsableContractAddress } from '../contract-address';
import { safeStringify } from '../../../protocol/serialization';
import { normalizeUsdReferenceTokens, resolveTokenUsdAnchor, type TokenUsdAnchor } from '../config/usd-reference-rate';
import {
  getJurisdictionStackId,
  isJurisdictionStackRef,
  normalizeStackChainId,
} from '../jurisdiction-stack';
export {
  getJurisdictionStackId,
  isJurisdictionStackRef,
} from '../jurisdiction-stack';

const firstDefined = <T>(...values: Array<T | undefined>): T | undefined => {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
};

const normalizeJurisdictionName = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

export const getJurisdictionConfigName = (jurisdiction?: Pick<JurisdictionConfig, 'name'> | null): string =>
  typeof jurisdiction?.name === 'string' ? jurisdiction.name.trim() : '';

type JurisdictionIdentitySource = {
  name?: unknown;
  jurisdictionName?: unknown;
  chainId?: unknown;
  depositoryAddress?: unknown;
  contracts?: { depository?: unknown } | null;
};

export const getJurisdictionIdentityRef = (jurisdiction: unknown): string => {
  if (!jurisdiction || typeof jurisdiction !== 'object') return '';
  const source = jurisdiction as JurisdictionIdentitySource;
  const depository = firstUsableContractAddress(
    source.depositoryAddress,
    source.contracts?.depository,
  );
  const chainId = normalizeStackChainId(source.chainId);
  return getJurisdictionStackId({
    depositoryAddress: depository || '',
    ...(chainId !== null ? { chainId } : {}),
  });
};

export const sameJurisdictionIdentity = (left: unknown, right: unknown): boolean => {
  const leftRef = getJurisdictionIdentityRef(left);
  const rightRef = getJurisdictionIdentityRef(right);
  return Boolean(leftRef && rightRef && leftRef === rightRef);
};

const getJReplicaStackId = (replica: JReplica | undefined): string => {
  if (!replica) return '';
  const depository = firstUsableContractAddress(replica.contracts?.depository);
  const chainId = normalizeStackChainId(replica.chainId);
  return getJurisdictionStackId({
    depositoryAddress: depository || '',
    ...(chainId !== null ? { chainId } : {}),
  });
};

const getJReplicaByName = (env: EntityRuntimeContext, name?: string | null): JReplica | undefined => {
  const normalized = normalizeJurisdictionName(name);
  if (!normalized) return undefined;
  const exact = env.state.jReplicas?.get(name as string);
  if (exact) return exact;
  for (const replica of env.state.jReplicas?.values?.() || []) {
    if (normalizeJurisdictionName(replica?.name) === normalized) {
      return replica;
    }
  }
  return undefined;
};

export const getJReplicaByJurisdictionRef = (env: EntityRuntimeContext, ref?: string | null): JReplica | undefined => {
  const raw = String(ref || '').trim();
  if (!raw) return undefined;
  if (!isJurisdictionStackRef(raw)) return undefined;
  const wanted = raw.toLowerCase();
  for (const replica of env.state.jReplicas?.values?.() || []) {
    if (getJReplicaStackId(replica) === wanted) return replica;
  }
  return undefined;
};

export type EntityTokenUsdAnchors = (tokenId: TokenId) => TokenUsdAnchor;

/**
 * USD anchors of one Entity, read from the reference rows in its committed
 * config. INVARIANT: every Entity-frame money rule priced in USD (rebalance
 * policy and fee, credit cap, swap policy mid) asks here and nowhere else. The
 * rows are part of the Entity state root, so two validators that watched the
 * chain to different heights still build the same frame; a validator's live
 * registry never reaches a frame output through this function.
 */
export const entityTokenUsdAnchors = (jurisdiction: Pick<JurisdictionConfig, 'usdReferenceTokens'> | undefined): EntityTokenUsdAnchors => {
  const referenceTokens = jurisdiction?.usdReferenceTokens;
  return tokenId => resolveTokenUsdAnchor(referenceTokens, tokenId);
};

/** A jurisdiction is named either by its label or by its stack id. */
const getNamedJReplica = (env: EntityRuntimeContext, name?: string): JReplica | undefined =>
  isJurisdictionStackRef(name) ? getJReplicaByJurisdictionRef(env, name) : getJReplicaByName(env, name);

const getCandidateReplica = (env: EntityRuntimeContext, current?: JurisdictionConfig): JReplica | undefined => {
  const named = getNamedJReplica(env, current?.name);
  if (named) return named;
  if (env.activeJurisdiction) {
    const active = env.state.jReplicas?.get(env.activeJurisdiction);
    if (active) return active;
  }
  for (const replica of env.state.jReplicas?.values?.() || []) {
    return replica;
  }
  return undefined;
};

export function resolveRuntimeJurisdictionConfig(
  env: EntityRuntimeContext,
  current?: JurisdictionConfig,
): JurisdictionConfig | undefined {
  const replica = getCandidateReplica(env, current);
  if (replica && current) {
    for (const [field, supplied, selected] of [
      ['chainId', current.chainId, replica.chainId],
      ['depositoryAddress', current.depositoryAddress, replica.contracts?.depository],
      ['entityRegistryAddress', current.entityRegistryAddress, replica.contracts?.entityRegistry],
    ] as const) {
      if (supplied !== undefined && String(supplied).toLowerCase() !== String(selected).toLowerCase()) {
        throw rejectFailure('ENTITY_JURISDICTION_BINDING_MISMATCH', `ENTITY_JURISDICTION_BINDING_MISMATCH:${field}`);
      }
    }
  }

  const depositoryAddress = firstUsableContractAddress(
    replica?.contracts?.depository,
    current?.depositoryAddress,
  );
  const entityRegistryAddress = firstUsableContractAddress(
    replica?.contracts?.entityRegistry,
    current?.entityRegistryAddress,
  );
  const rawChainId = firstDefined<number | bigint>(
    replica?.chainId,
    current?.chainId,
  );
  const chainId =
    typeof rawChainId === 'bigint'
      ? Number(rawChainId)
      : (typeof rawChainId === 'number' && Number.isFinite(rawChainId) ? rawChainId : undefined);
  const entityRegistryDeploymentBlock = firstDefined<number>(
    replica?.entityRegistryDeploymentBlock,
    current?.entityRegistryDeploymentBlock,
  );
  const blockTimeMs = firstDefined(current?.blockTimeMs, replica?.blockTimeMs);

  const currentName = current?.name?.trim() || undefined;
  const currentAddress = current?.address?.trim() || undefined;
  const replicaAddress = replica?.rpcs?.[0]?.trim() || undefined;
  const name = firstDefined(currentName, replica?.name, env.activeJurisdiction);
  const address = firstDefined(
    currentAddress,
    replicaAddress,
    name ? `jreplica://${name}` : undefined,
  );

  if (!name || !address || !depositoryAddress || !entityRegistryAddress) {
    return current;
  }
  // Rows already in a config are that Entity's committed rows and stay as they
  // are; a config without rows takes the J replica's verified rows.
  const usdReferenceTokens = normalizeUsdReferenceTokens(
    current?.usdReferenceTokens ?? replica?.usdReferenceTokens ?? [],
  );

  return {
    ...current,
    name,
    address,
    entityRegistryAddress,
    depositoryAddress,
    // No rows and an absent field are one state, so it has one committed form.
    ...(usdReferenceTokens.length > 0 ? { usdReferenceTokens } : {}),
    ...(chainId !== undefined ? { chainId } : {}),
    ...(blockTimeMs !== undefined ? { blockTimeMs } : {}),
    ...(entityRegistryDeploymentBlock !== undefined ? { entityRegistryDeploymentBlock } : {}),
  };
}

export function requireRuntimeJurisdictionConfigByName(
  env: EntityRuntimeContext,
  name: string | undefined | null,
  current?: JurisdictionConfig,
): JurisdictionConfig {
  const configuredName = String(name || current?.name || '').trim();
  if (!configuredName) {
    throw new Error('ENTITY_JURISDICTION_MISSING');
  }

  const replica = getNamedJReplica(env, configuredName);
  if (!replica) {
    throw new Error(`ENTITY_JURISDICTION_UNAVAILABLE: ${configuredName}`);
  }

  const candidate: JurisdictionConfig = {
    name: replica.name || configuredName,
    address: current?.address || replica.rpcs?.[0] || `jreplica://${replica.name || configuredName}`,
    entityRegistryAddress:
      current?.entityRegistryAddress ||
      replica.contracts?.entityRegistry ||
      '',
    depositoryAddress:
      current?.depositoryAddress ||
      replica.contracts?.depository ||
      '',
    ...(
      current?.chainId !== undefined
        ? { chainId: current.chainId }
        : replica.chainId !== undefined
          ? { chainId: replica.chainId }
          : {}
    ),
    ...(current?.blockTimeMs !== undefined ? { blockTimeMs: current.blockTimeMs } : {}),
    ...(current?.registrationBlock !== undefined ? { registrationBlock: current.registrationBlock } : {}),
    ...(current?.entityRegistryDeploymentBlock !== undefined
      ? { entityRegistryDeploymentBlock: current.entityRegistryDeploymentBlock }
      : replica.entityRegistryDeploymentBlock !== undefined
          ? { entityRegistryDeploymentBlock: replica.entityRegistryDeploymentBlock }
          : {}),
    ...(current?.accountDisputeFloorSeconds !== undefined
      ? { accountDisputeFloorSeconds: current.accountDisputeFloorSeconds }
      : {}),
    ...(current?.rebalancePolicyUsd ? { rebalancePolicyUsd: current.rebalancePolicyUsd } : {}),
    ...(current?.usdReferenceTokens ? { usdReferenceTokens: current.usdReferenceTokens } : {}),
  };

  const resolved = resolveRuntimeJurisdictionConfig(env, {
    ...candidate,
    name: replica.name || configuredName,
  });
  const resolvedName = getJurisdictionConfigName(resolved);
  const requestedStackId = isJurisdictionStackRef(configuredName) ? configuredName.toLowerCase() : '';
  const resolvedStackId = getJurisdictionStackId(resolved);
  const sameRequestedRef = requestedStackId
    ? resolvedStackId === requestedStackId
    : normalizeJurisdictionName(resolvedName) === normalizeJurisdictionName(configuredName);
  if (!resolved || !sameRequestedRef) {
    throw new Error(`ENTITY_JURISDICTION_RESOLVE_FAILED: ${configuredName}`);
  }
  if (!resolved.depositoryAddress || !resolved.entityRegistryAddress || !resolved.chainId) {
    throw new Error(`ENTITY_JURISDICTION_INCOMPLETE: ${configuredName}`);
  }
  return resolved;
}

const sameEntity = (replica: EntityReplica, entityId: string): boolean =>
  String(replica?.entityId || '').toLowerCase() === String(entityId || '').toLowerCase();

const sameSigner = (replica: EntityReplica, signerId?: string | null): boolean => {
  if (!signerId) return false;
  return String(replica?.signerId || '').toLowerCase() === String(signerId).toLowerCase();
};

function assertEntityJurisdictionBinding(
  env: EntityRuntimeContext,
  entityId: string,
  incomingJurisdiction?: JurisdictionConfig | null,
): void {
  const incomingName = getJurisdictionConfigName(incomingJurisdiction);
  if (!incomingName) {
    throw new Error(`ENTITY_JURISDICTION_MISSING: entity=${entityId}`);
  }
  for (const replica of env.state.eReplicas?.values?.() || []) {
    if (!sameEntity(replica, entityId)) continue;
    const existingName = getJurisdictionConfigName(replica.state?.config?.jurisdiction);
    if (!existingName) continue;
    if (!sameAccountJurisdiction(replica.state?.config?.jurisdiction, incomingJurisdiction)) {
      throw new Error(
        `ENTITY_JURISDICTION_CONFLICT: entity=${entityId} existing=${existingName} incoming=${incomingName}`,
      );
    }
  }
}

export function requireBoundEntityConfig(
  env: EntityRuntimeContext,
  entityId: string,
  config: ConsensusConfig,
): ConsensusConfig {
  const resolved = mergeRuntimeJurisdictionConfig(config, env);
  const jurisdictionName = getJurisdictionConfigName(resolved.jurisdiction);
  if (!jurisdictionName) {
    throw new Error(`ENTITY_JURISDICTION_MISSING: entity=${entityId}`);
  }
  const jurisdiction = requireRuntimeJurisdictionConfigByName(env, jurisdictionName, resolved.jurisdiction);
  // INVARIANT: an Entity is created with exactly the reference rows its J
  // replica verified against the registry. Rows the importer supplies must equal
  // them, so nobody prices an Entity by a contract the chain lists elsewhere.
  const replicaRows = normalizeUsdReferenceTokens(getNamedJReplica(env, jurisdiction.name)?.usdReferenceTokens ?? []);
  if (safeStringify(normalizeUsdReferenceTokens(jurisdiction.usdReferenceTokens ?? [])) !== safeStringify(replicaRows)) {
    throw rejectFailure('ENTITY_JURISDICTION_BINDING_MISMATCH', 'ENTITY_JURISDICTION_BINDING_MISMATCH:usdReferenceTokens');
  }
  assertEntityJurisdictionBinding(env, entityId, jurisdiction);
  return {
    ...resolved,
    jurisdiction,
  };
}

export function backfillEntityJurisdictionBinding(
  env: EntityRuntimeContext,
  entityId: string,
  jurisdiction: JurisdictionConfig,
): void {
  const jurisdictionName = getJurisdictionConfigName(jurisdiction);
  if (!jurisdictionName) return;
  for (const replica of env.state.eReplicas?.values?.() || []) {
    if (!sameEntity(replica, entityId)) continue;
    const existingName = getJurisdictionConfigName(replica.state?.config?.jurisdiction);
    if (existingName) continue;
    replica.state.config = {
      ...replica.state.config,
      jurisdiction,
    };
  }
}

const readStrictJurisdictionStackId = (jurisdiction: unknown): string => {
  if (!jurisdiction || typeof jurisdiction !== 'object') return '';
  const chainId = normalizeStackChainId((jurisdiction as { chainId?: unknown }).chainId);
  const depositoryAddress = firstUsableContractAddress(
    (jurisdiction as { depositoryAddress?: unknown }).depositoryAddress,
  );
  if (chainId === null || !depositoryAddress) return '';
  return getJurisdictionStackId({ chainId, depositoryAddress });
};

function sameAccountJurisdiction(sourceJurisdiction: unknown, targetJurisdiction: unknown): boolean {
  const sourceStackId = readStrictJurisdictionStackId(sourceJurisdiction);
  const targetStackId = readStrictJurisdictionStackId(targetJurisdiction);
  return Boolean(sourceStackId && targetStackId && sourceStackId === targetStackId);
}

export function requireEntityRuntimeJurisdictionConfig(
  env: EntityRuntimeContext,
  entityId: string,
  signerId?: string | null,
): JurisdictionConfig {
  let exactSignerName = '';
  let foundName = '';
  for (const replica of env.state.eReplicas?.values?.() || []) {
    if (!sameEntity(replica, entityId)) continue;
    const name = getJurisdictionConfigName(replica.state?.config?.jurisdiction);
    if (!name) continue;
    if (sameSigner(replica, signerId)) {
      exactSignerName = name;
      break;
    }
    if (!foundName) {
      foundName = name;
      continue;
    }
    if (normalizeJurisdictionName(foundName) !== normalizeJurisdictionName(name)) {
      throw new Error(`ENTITY_JURISDICTION_CONFLICT: entity=${entityId} existing=${foundName} incoming=${name}`);
    }
  }

  const name = exactSignerName || foundName;
  if (!name) {
    throw new Error(`ENTITY_JURISDICTION_MISSING: entity=${entityId}`);
  }

  return requireRuntimeJurisdictionConfigByName(env, name);
}

function mergeRuntimeJurisdictionConfig(
  config: ConsensusConfig,
  env: EntityRuntimeContext,
): ConsensusConfig {
  const jurisdiction = resolveRuntimeJurisdictionConfig(env, config.jurisdiction);
  if (!jurisdiction) return config;
  return {
    ...config,
    jurisdiction,
  };
}
