import { ethers } from 'ethers';

import type { RuntimeReplica } from '../../../runtime/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import type { JAdapter } from '../types';
import { getLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';

export type LocalJEventIngressSource = JAdapter | JReplica;

export type BoundLocalJEventIngressSource = {
  replica: JReplica;
  replicaName: string;
  chainId: number;
  depositoryAddress: string;
  entityRegistryAddress: string;
};

const requireChainId = (value: unknown, context: string): number => {
  const chainId = Number(value);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`J_EVENT_LOCAL_SOURCE_CHAIN_ID_INVALID:${context}:${String(value)}`);
  }
  return chainId;
};

const requireAddress = (value: unknown, field: string, context: string): string => {
  const raw = String(value ?? '').trim();
  if (!ethers.isAddress(raw) || raw === ethers.ZeroAddress) {
    throw new Error(`J_EVENT_LOCAL_SOURCE_${field}_INVALID:${context}:${raw || 'missing'}`);
  }
  return ethers.getAddress(raw).toLowerCase();
};

const replicaDepository = (replica: JReplica): unknown =>
  replica.contracts?.depository;

const replicaEntityRegistry = (replica: JReplica): unknown =>
  replica.contracts?.entityRegistry;

/**
 * Binds manual event ingress to an object reference already owned by this RuntimeReplica.
 * Serialized HTTP/peer data can copy fields but cannot satisfy this identity
 * check, so it cannot select or relabel a jurisdiction stack.
 */
export const bindLocalJEventIngressSource = (
  env: RuntimeReplica,
  source: LocalJEventIngressSource | null | undefined,
  context: string,
): BoundLocalJEventIngressSource => {
  if (!source || typeof source !== 'object') {
    throw new Error(`J_EVENT_LOCAL_SOURCE_REQUIRED:${context}`);
  }
  const matches = [...(env.state.jReplicas?.entries() ?? [])].filter(([name, replica]) =>
    replica === source || getLiveJAdapter(env, name) === source
  );
  const [matched] = matches;
  if (!matched) {
    throw new Error(`J_EVENT_LOCAL_SOURCE_NOT_REGISTERED:${context}`);
  }
  if (matches.length !== 1) {
    throw new Error(`J_EVENT_LOCAL_SOURCE_AMBIGUOUS:${context}:${matches.map(([name]) => name).sort().join(',')}`);
  }

  const [replicaName, replica] = matched;
  const chainId = requireChainId(replica.chainId, context);
  const depositoryAddress = requireAddress(replicaDepository(replica), 'DEPOSITORY', context);
  const entityRegistryAddress = requireAddress(replicaEntityRegistry(replica), 'ENTITY_REGISTRY', context);
  const adapter = getLiveJAdapter(env, replicaName);
  if (adapter) {
    const adapterChainId = requireChainId(adapter.chainId, `${context}:adapter`);
    const adapterDepository = requireAddress(adapter.addresses?.depository, 'DEPOSITORY', `${context}:adapter`);
    const adapterEntityRegistry = requireAddress(adapter.addresses?.entityRegistry, 'ENTITY_REGISTRY', `${context}:adapter`);
    if (adapterChainId !== chainId) {
      throw new Error(
        `J_EVENT_LOCAL_SOURCE_CHAIN_ID_MISMATCH:${context}:replica=${chainId}:adapter=${adapterChainId}`,
      );
    }
    if (adapterDepository !== depositoryAddress) {
      throw new Error(
        `J_EVENT_LOCAL_SOURCE_DEPOSITORY_MISMATCH:${context}` +
        `:replica=${depositoryAddress}:adapter=${adapterDepository}`,
      );
    }
    if (adapterEntityRegistry !== entityRegistryAddress) {
      throw new Error(
        `J_EVENT_LOCAL_SOURCE_ENTITY_REGISTRY_MISMATCH:${context}` +
        `:replica=${entityRegistryAddress}:adapter=${adapterEntityRegistry}`,
      );
    }
  }

  return {
    replica,
    replicaName,
    chainId,
    depositoryAddress,
    entityRegistryAddress,
  };
};
