import {
  emptyDisputeReferences,
  mergeDisputeReferences,
  validateDisputeReferences,
} from '../../../protocol/dispute/reference-state';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { mergeJurisdictionTokenRegistry } from '../jurisdiction-runtime/token-registry';

const normalizedLabel = (value: unknown): string => String(value || '').trim().toLowerCase();

const depositoryOf = (replica: JReplica | null | undefined): string =>
  normalizedLabel(replica?.contracts?.depository);

export const watcherChainIdOf = (replica: JReplica | null | undefined): number | null => {
  const chainId = Number(replica?.chainId);
  return Number.isFinite(chainId) && chainId > 0 ? Math.floor(chainId) : null;
};

export const findWatcherJurisdictionReplica = (
  env: RuntimeReplica,
  depositoryAddress?: string,
  chainId?: number,
): JReplica | null => {
  const replicas = [...(env.state.jReplicas?.values() || [])];
  if (replicas.length === 0) return null;

  const depository = normalizedLabel(depositoryAddress);
  const normalizedChainId =
    Number.isFinite(chainId) && Number(chainId) > 0 ? Math.floor(Number(chainId)) : null;
  if (depository || normalizedChainId !== null) {
    const addressMatches = replicas.filter(replica => !depository || depositoryOf(replica) === depository);
    const exact =
      normalizedChainId === null
        ? addressMatches
        : addressMatches.filter(replica => watcherChainIdOf(replica) === normalizedChainId);
    if (exact.length > 1) {
      throw new Error(`J_WATCHER_JURISDICTION_AMBIGUOUS:${normalizedChainId ?? 'any'}:${depository || 'any'}`);
    }
    return exact[0] ?? null;
  }

  const active = env.activeJurisdiction ? env.state.jReplicas?.get(env.activeJurisdiction) : undefined;
  return active ?? replicas[0] ?? null;
};

export const requireWatcherJurisdictionReplica = (
  env: RuntimeReplica,
  depositoryAddress: string | undefined,
  chainId: number | undefined,
  context: string,
): JReplica => {
  const replica = findWatcherJurisdictionReplica(env, depositoryAddress, chainId);
  if (replica) return replica;
  const available = [...(env.state.jReplicas?.values() || [])]
    .map(candidate => {
      const addr = normalizedLabel(candidate.contracts?.depository);
      return `${candidate.name || 'unnamed'}/${String(candidate.chainId ?? 'missing')}/${addr || 'missing'}`;
    })
    .join(',');
  throw new Error(
    `J_WATCHER_JURISDICTION_NOT_FOUND:${context}` +
      `:chain=${String(chainId ?? 'any')}` +
      `:depository=${normalizedLabel(depositoryAddress) || 'any'}` +
      `:available=${available || 'none'}`,
  );
};

/** Apply the durable cursor transaction while constructing an R-frame. */
export const applyWatcherJurisdictionCursor = (
  env: RuntimeReplica,
  data: Extract<RuntimeTx, { type: 'advanceJWatcherCursor' }>['data'],
): void => {
  if (!Number.isSafeInteger(data.blockNumber) || data.blockNumber < 0) {
    throw new Error(`J_WATCHER_CURSOR_INVALID:${String(data.blockNumber)}`);
  }
  const replica = requireWatcherJurisdictionReplica(env, data.depositoryAddress, data.chainId, 'cursor-apply');
  const current = replica.blockNumber ?? 0n;
  if (typeof current !== 'bigint' || current < 0n) {
    throw new Error(`J_WATCHER_COMMITTED_CURSOR_INVALID:${String(current)}`);
  }
  if (data.disputeReferences) {
    validateDisputeReferences(data.disputeReferences, data.blockNumber);
    replica.disputeReferences = mergeDisputeReferences(
      replica.disputeReferences ?? emptyDisputeReferences(),
      data.disputeReferences,
    );
  }
  if (data.registeredTokens) {
    replica.tokenRegistry = mergeJurisdictionTokenRegistry(replica.tokenRegistry ?? [], data.registeredTokens);
  }
  replica.blockNumber = current > BigInt(data.blockNumber) ? current : BigInt(data.blockNumber);
};
