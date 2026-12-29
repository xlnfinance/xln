import { referencesThrough, type DisputeReferenceState } from '../../../../protocol/dispute/reference-state';
import type { JTokenInfo } from '../../types';
import type { RuntimeReplica, RuntimeTx } from '../../../../runtime/types';
import { enqueueRuntimeInput } from '../../../../runtime/mempool/input-queue';
import {
  normalizeJurisdictionTokenRegistry,
} from '../../../machine/jurisdiction-runtime/token-registry';
import { applyWatcherJurisdictionCursor } from '../../../machine/events/watcher-cursor';

export { applyWatcherJurisdictionCursor };
import {
  getEntityCertifiedJAnchor,
  getValidatorJContiguousThroughHeight,
  getValidatorJExpectedBlockHash,
  assertValidatorJHistoryMatchesCertifiedAnchor,
} from '../../../machine/local-history';
import { markLocalJAuthorityRuntimeTx } from '../../../machine/registration-evidence';
import {
  findWatcherJurisdictionReplica,
  getMinimumCommittedSignerJHeight,
  isEntityReplicaRelevantToWatcher,
  requireWatcherJurisdictionReplica,
  watcherChainIdOf,
} from './watcher-replica';

export type PendingWatcherJHistoryRange = {
  fromBlock: number;
  toBlock: number;
  tipBlockHash: string;
  replicaKeys: Set<string>;
};

export const getWatcherStartBlock = (
  env: RuntimeReplica,
  depositoryAddress?: string,
  chainId?: number,
): number => {
  const replica = depositoryAddress || chainId !== undefined
    ? requireWatcherJurisdictionReplica(env, depositoryAddress, chainId, 'start-block')
    : findWatcherJurisdictionReplica(env, depositoryAddress, chainId);
  const replicaHeight = Number(replica?.blockNumber ?? 0n);
  const signerHeight = getMinimumCommittedSignerJHeight(env, replica ?? undefined);
  const height = signerHeight === null
    ? replicaHeight
    : Math.min(replicaHeight, signerHeight);
  return Number.isFinite(height) && height >= 0
    ? Math.max(1, Math.floor(height) + 1)
    : 1;
};

export const buildWatcherCursorTx = (
  env: RuntimeReplica,
  blockNumber: number,
  depositoryAddress?: string,
  chainId?: number,
  disputeReferences?: DisputeReferenceState,
): Extract<RuntimeTx, { type: 'advanceJWatcherCursor' }> | undefined => {
  const replica = depositoryAddress || chainId !== undefined
    ? requireWatcherJurisdictionReplica(env, depositoryAddress, chainId, 'cursor-update')
    : findWatcherJurisdictionReplica(env, depositoryAddress, chainId);
  if (!replica) throw new Error('J_WATCHER_JURISDICTION_NOT_FOUND:cursor-update');
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new Error(`J_WATCHER_CURSOR_INVALID:${String(blockNumber)}`);
  }
  const current = replica.blockNumber ?? 0n;
  if (typeof current !== 'bigint' || current < 0n) {
    throw new Error(`J_WATCHER_COMMITTED_CURSOR_INVALID:${String(current)}`);
  }
  if (current >= BigInt(blockNumber)) return;

  const depository = String(
    replica.contracts?.depository || '',
  ).trim().toLowerCase();
  if (!depository) throw new Error('J_WATCHER_DEPOSITORY_MISSING:cursor-update');
  const replicaChainId = watcherChainIdOf(replica);
  if (replicaChainId === null) {
    throw new Error('J_WATCHER_CHAIN_ID_MISSING:cursor-update');
  }
  const cursorTx: Extract<RuntimeTx, { type: 'advanceJWatcherCursor' }> = {
    type: 'advanceJWatcherCursor',
    data: {
      depositoryAddress: depository,
      chainId: replicaChainId,
      blockNumber,
      ...(disputeReferences ? { disputeReferences: referencesThrough(disputeReferences, blockNumber) } : {}),
    },
  };
  return markLocalJAuthorityRuntimeTx(cursorTx);
};

export const updateWatcherJurisdictionCursor = (
  env: RuntimeReplica,
  blockNumber: number,
  depositoryAddress?: string,
  chainId?: number,
  disputeReferences?: DisputeReferenceState,
): void => {
  const cursor = buildWatcherCursorTx(env, blockNumber, depositoryAddress, chainId, disputeReferences);
  if (!cursor) return;
  enqueueRuntimeInput(env, {
    timestamp: blockNumber,
    runtimeTxs: [cursor],
    entityInputs: [],
  });
};

/** Build a local-authority WAL tx authenticating one TokenRegistered log against Depository metadata. */
export const buildRegisteredTokenCursorTx = (
  args: Record<string, unknown>,
  depositoryAddress: string,
  chainId: number,
  registry: readonly JTokenInfo[],
): Extract<RuntimeTx, { type: 'advanceJWatcherCursor' }> => {
  const tokenId = Number(args['tokenId']);
  const tokenType = Number(args['tokenType']);
  const address = String(args['contractAddress'] ?? '').trim().toLowerCase();
  const rawExternalId = args['externalTokenId'];
  const externalTokenId = typeof rawExternalId === 'bigint' ? rawExternalId : BigInt(String(rawExternalId ?? ''));
  const normalized = normalizeJurisdictionTokenRegistry([...registry]);
  const matched = normalized.find(token => token.tokenId === tokenId);
  if (
    !matched ||
    matched.tokenType !== tokenType ||
    matched.address.toLowerCase() !== address ||
    matched.externalTokenId !== externalTokenId
  ) {
    throw new Error(`J_TOKEN_REGISTERED_METADATA_MISMATCH:tokenId=${tokenId}:address=${address}`);
  }
  return markLocalJAuthorityRuntimeTx({
    type: 'advanceJWatcherCursor',
    data: {
      depositoryAddress: depositoryAddress.toLowerCase(),
      chainId,
      blockNumber: 0,
      registeredTokens: [matched],
    },
  });
};

export const isWatcherJHistoryRangeDurable = (
  env: RuntimeReplica,
  range: PendingWatcherJHistoryRange,
): boolean => {
  if (
    !Number.isSafeInteger(range.fromBlock) ||
    !Number.isSafeInteger(range.toBlock) ||
    range.fromBlock <= 0 ||
    range.toBlock < range.fromBlock
  ) {
    throw new Error(`J_WATCHER_PENDING_SCAN_RANGE_INVALID:${range.fromBlock}:${range.toBlock}`);
  }
  const tipHash = String(range.tipBlockHash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(tipHash)) {
    throw new Error(`J_WATCHER_PENDING_SCAN_TIP_INVALID:${range.toBlock}`);
  }
  for (const replicaKey of range.replicaKeys) {
    const replica = env.state.eReplicas?.get(replicaKey);
    if (!replica) return false;
    // Board rotation can retire a seat between enqueue and the WAL check.
    // The next poll independently checks coverage for every new active seat.
    if (!isEntityReplicaRelevantToWatcher(env, replica)) continue;
    const anchor = getEntityCertifiedJAnchor(replica.state);
    if (anchor && anchor.height > range.toBlock) {
      assertValidatorJHistoryMatchesCertifiedAnchor(replica.state, replica.jHistory);
      continue;
    }
    if (!replica.jHistory) return false;
    if (
      getValidatorJContiguousThroughHeight(replica.state, replica.jHistory) <
      range.toBlock
    ) return false;
    const observed = getValidatorJExpectedBlockHash(
      replica.state,
      replica.jHistory,
      range.toBlock,
    );
    if (String(observed || '').toLowerCase() !== tipHash) {
      throw new Error(
        `J_WATCHER_PENDING_SCAN_TIP_CONFLICT:${range.toBlock}:` +
        `expected=${tipHash}:observed=${String(observed || 'missing').toLowerCase()}`,
      );
    }
  }
  return true;
};
