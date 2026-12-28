import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { JurisdictionConfig } from '../../../../protocol/config/jurisdiction-config';
import {
  getJurisdictionConfigName,
  requireRuntimeJurisdictionConfigByName,
} from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { requireUsableContractAddress } from '../../../../jurisdiction/machine/contract-address';
import { addMessage } from '../../../frame-events';

/** The chain this Entity sends to. When it cannot be used, the Entity says why and the transaction does nothing else. */
export const readConfiguredJurisdiction = <T>(
  env: EntityRuntimeContext,
  state: EntityState,
  messages: { missing: string; unavailable: string },
  read: (jurisdiction: JurisdictionConfig) => T,
): T | undefined => {
  const configuredName = getJurisdictionConfigName(state.config.jurisdiction);
  if (!configuredName) {
    addMessage(state, `❌ ${messages.missing}`);
    return undefined;
  }
  try {
    return read(requireRuntimeJurisdictionConfigByName(env, configuredName, state.config.jurisdiction));
  } catch (error) {
    addMessage(state, `❌ ${messages.unavailable}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};

export const requireConfiguredJurisdiction = (
  env: EntityRuntimeContext, state: EntityState, action: string,
): JurisdictionConfig => {
  const configuredName = getJurisdictionConfigName(state.config.jurisdiction);
  if (!configuredName) throw new Error(`${action}_JURISDICTION_MISSING`);
  return requireRuntimeJurisdictionConfigByName(env, configuredName, state.config.jurisdiction);
};

/** The chain and the EntityRegistry that a signed registry action names. */
export const requireRegistryDomain = (env: EntityRuntimeContext, state: EntityState, action: string) => {
  const jurisdiction = requireConfiguredJurisdiction(env, state, action);
  const chainId = BigInt(jurisdiction.chainId ?? 0);
  if (chainId <= 0n) throw new Error(`${action}_CHAIN_ID_INVALID:${chainId}`);
  const entityRegistryAddress = requireUsableContractAddress(
    'entity_registry', jurisdiction.entityRegistryAddress,
  ).toLowerCase();
  return { jurisdiction, chainId, entityRegistryAddress };
};
