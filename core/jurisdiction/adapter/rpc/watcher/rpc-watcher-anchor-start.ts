import { normalizeEntityRef } from '../../../../support/boundary-guards';
import { emptyDisputeReferences, referencesThrough } from '../../../../protocol/dispute/reference-state';
import type { EntityReplica } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { JReplica } from '../../../../types/jurisdiction-runtime';
import { hasJBatchWork } from '../../../machine/batch';
import { getEntityConfigBoardHash } from '../../../../hanko/signing';
import { buildJAnchorTx } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import { isSingleSignerEntity } from '../../../../entity/consensus/replica-validation';
import { enqueueRuntimeInput } from '../../../../runtime/mempool/input-queue';
import { getJScanHistory } from '../../../../runtime/mempool/j-scan-carry';
import { isEntityReplicaRelevantToWatcher } from '../../watcher';
import { readJHistoryAnchorStartFromStorage, type JHistoryAnchorStart } from '../state-anchor/rpc-proven-values-root';
import type { RpcWatcherServices, RpcWatcherSession } from './rpc-watcher-types';

type AnchorStartRequest = {
  session: RpcWatcherSession;
  services: RpcWatcherServices;
  watcherReplica: JReplica;
  safeToBlock: number;
  isCancelled(): boolean;
  isPaused(): boolean;
  emitDebug(payload: Record<string, unknown>): void;
};

const hasEntries = (ledger: EntityReplica['state']['outDebtsByToken']): boolean =>
  [...(ledger?.values() ?? [])].some((byId) => byId.size > 0);

/** A live lock or pull may already be revealed on chain, and only history carries that reveal. */
const hasOpenCondition = (state: EntityReplica['state']): boolean =>
  [...state.accounts.values()].some(({ state: account }) => Boolean(account.locks?.size || account.pulls?.size));

/**
 * A fresh import its own signer certifies alone: lazy (no registration fence,
 * which needs a J-prefix certificate), no J finality and no scanned history,
 * and none of the local state applyJHistoryAnchor refuses (sent batch, pending
 * EntityRegistry action, debts). Everything else keeps the full history scan.
 * So does a held seat (member-sync.ts): it commits no 'j_anchor' before its watcher has read the chain, and the
 * watcher would wait for that commit for ever. A free seat commits the anchor in the frame that takes it, so no
 * backup holds a queued one.
 */
const isAnchorCandidate = (env: RuntimeReplica, replicaKey: string, replica: EntityReplica): boolean => {
  const { state } = replica;
  const jurisdiction = state.config.jurisdiction;
  return Boolean(jurisdiction) && jurisdiction?.registrationBlock === undefined && !replica.memberSync
    && !state.jHistoryFinality && replica.isProposer && isSingleSignerEntity(state)
    && state.config.validators.length === 1 && normalizeEntityRef(state.config.validators[0]) === normalizeEntityRef(replica.signerId)
    && !getJScanHistory(env, replicaKey, replica)
    && !state.jBatchState?.sentBatch && !(state.jBatchState?.supersededBatches?.length)
    && !(state.jBatchState && hasJBatchWork(state.jBatchState))
    && !state.entityRegistryActionState?.pending
    && !hasEntries(state.outDebtsByToken) && !hasEntries(state.inDebtsByToken) && !hasOpenCondition(state);
};

const isAnchorTxAt = (height: number) => (tx: EntityTx): boolean =>
  tx.type === 'j_anchor' && tx.data.anchorHeight === height;

/** The enqueued 'j_anchor' still waits in the Runtime queue, the Entity mempool or an open frame. */
const isJAnchorQueued = (env: RuntimeReplica, replicaKey: string, height: number): boolean => {
  const replica = env.state.eReplicas.get(replicaKey);
  if (!replica) return false;
  const entityId = normalizeEntityRef(replica.state.entityId);
  const atHeight = isAnchorTxAt(height);
  return (env.runtimeMempool?.entityInputs ?? []).some(input =>
    normalizeEntityRef(input.entityId) === entityId && (input.entityTxs ?? []).some(atHeight))
    || replica.mempool.some(atHeight)
    || Boolean(replica.proposal?.txs.some(atHeight))
    || Boolean(replica.lockedFrame?.txs.some(atHeight));
};

/**
 * Starts a fresh import at the confirmed tip instead of the EntityRegistry
 * deployment: values only from eth_getProof under the authenticated tip
 * header, admitted by the Entity's own 'j_anchor' frame. The scan cursor moves
 * to the anchor only after every anchored replica committed it; the first
 * range after it is then fenced by the anchor hash as its finalized parent.
 * Only an explicit 'history' read result keeps full history; evidence errors
 * propagate unchanged. Returns true while this poll must not scan.
 */
export const startWatcherFromStorageAnchor = async (request: AnchorStartRequest): Promise<boolean> => {
  const { session, services } = request;
  const env = session.env;
  const pending = session.pendingAnchor;
  if (pending) {
    const uncommitted = pending.replicaKeys.filter(replicaKey =>
      env.state.eReplicas.get(replicaKey)?.state.jHistoryFinality?.finalizedThroughHeight !== pending.height);
    if (uncommitted.length > 0) {
      if (uncommitted.some(replicaKey => isJAnchorQueued(env, replicaKey, pending.height))) return true;
      // A proposer dropped the anchor on local state it refuses. The cursor
      // never moved, so full history resumes from the lowest replica; a replica
      // that committed the anchor takes no page at or below it.
      session.pendingAnchor = null;
      request.emitDebug({ event: 'j_watch_anchor_refused', height: pending.height, replicas: uncommitted });
      return false;
    }
    session.pendingAnchor = null;
    session.disputeReferences = referencesThrough(
      request.watcherReplica.disputeReferences ?? emptyDisputeReferences(), pending.height,
    );
    session.lastSyncedBlock = Math.max(session.lastSyncedBlock, pending.height);
    request.emitDebug({ event: 'j_watch_anchor_committed', height: pending.height, replicas: pending.replicaKeys });
    return false;
  }
  if (services.mode !== 'rpc' && services.mode !== 'anvil') return false;
  if (session.pendingHistoryRange) return false;
  const relevant = [...env.state.eReplicas.entries()]
    .filter(([, replica]) => isEntityReplicaRelevantToWatcher(env, replica, request.watcherReplica));
  if (relevant.length === 0) return false;
  if (!relevant.every(([replicaKey, replica]) => isAnchorCandidate(env, replicaKey, replica))) return false;
  if (relevant.some(([, replica]) => Number(replica.state.lastFinalizedJHeight) >= request.safeToBlock)) return false;
  // A board that does not commit to the Entity id (numbered) proposes nothing
  // until its EntityRegistered/BoardActivated history certifies it
  // (SELF_BOARD_CERTIFICATION_REQUIRED), so its 'j_anchor' could never commit.
  for (const [, replica] of relevant) {
    if (await getEntityConfigBoardHash(env, replica.state.config) !== normalizeEntityRef(replica.state.entityId)) return false;
  }
  const expectedReplicaKeys = new Set(relevant.map(([replicaKey]) => replicaKey));
  const [header] = await services.readBlockHeaders([request.safeToBlock]);
  if (!header || header.jHeight !== request.safeToBlock) {
    throw new Error(`J_ANCHOR_START_HEADER_MISSING:${request.safeToBlock}`);
  }
  const send = (method: string, params: unknown[]) => services.provider.send(method, params);
  const starts: Array<{
    replicaKey: string;
    replica: EntityReplica;
    expectedAccountTokens: Map<string, Set<number>>;
    start: Extract<JHistoryAnchorStart, { kind: 'anchor' }>;
  }> = [];
  for (const [replicaKey, replica] of relevant) {
    const jurisdiction = replica.state.config.jurisdiction;
    if (!jurisdiction) throw new Error(`J_ANCHOR_START_JURISDICTION_MISSING:${replicaKey}`);
    const accounts = new Map([...replica.state.accounts].map(([counterpartyId, account]) =>
      [counterpartyId, [...account.state.deltas.keys()]]));
    const expectedAccountTokens = new Map([...accounts].map(([counterpartyId, tokenIds]) =>
      [counterpartyId, new Set(tokenIds)]));
    const start = await readJHistoryAnchorStartFromStorage({
      send,
      jurisdiction,
      entityId: replica.state.entityId,
      blockNumber: request.safeToBlock,
      authenticatedBlockHash: header.jBlockHash,
      accounts,
    });
    if (start.kind === 'history') {
      request.emitDebug({ event: 'j_watch_anchor_history', replica: replicaKey, reason: start.reason });
      return false;
    }
    starts.push({ replicaKey, replica, expectedAccountTokens, start });
  }
  // Read-only up to here; the Runtime is touched only below.
  // Complete all async board-hash checks before the final synchronous validation pass.
  const boardHashes = new Map<string, string>();
  for (const entry of starts) {
    boardHashes.set(entry.replicaKey, await getEntityConfigBoardHash(env, entry.replica.state.config));
  }
  if (request.isCancelled() || request.isPaused()) return true;
  // Final synchronous re-validation immediately before enqueueRuntimeInput so no
  // awaited read can interleave with replica, board, or account delta changes.
  const liveRelevantKeys = new Set(
    [...env.state.eReplicas.entries()]
      .filter(([, replica]) => isEntityReplicaRelevantToWatcher(env, replica, request.watcherReplica))
      .map(([replicaKey]) => replicaKey),
  );
  if (
    liveRelevantKeys.size !== expectedReplicaKeys.size
    || [...expectedReplicaKeys].some((replicaKey) => !liveRelevantKeys.has(replicaKey))
  ) {
    request.emitDebug({ event: 'j_watch_anchor_stale_candidate', height: request.safeToBlock });
    return false;
  }
  const liveStarts: Array<{ replicaKey: string; replica: EntityReplica; start: Extract<JHistoryAnchorStart, { kind: 'anchor' }> }> = [];
  for (const entry of starts) {
    const liveReplica = env.state.eReplicas.get(entry.replicaKey);
    const accountsUnchanged = liveReplica !== undefined
      && liveReplica.state.accounts.size === entry.expectedAccountTokens.size
      && [...entry.expectedAccountTokens].every(([counterpartyId, expectedTokens]) => {
        const liveAccount = liveReplica.state.accounts.get(counterpartyId);
        if (!liveAccount || liveAccount.state.deltas.size !== expectedTokens.size) return false;
        return [...expectedTokens].every(tokenId => liveAccount.state.deltas.has(tokenId));
      });
    if (
      !liveReplica
      || !isEntityReplicaRelevantToWatcher(env, liveReplica, request.watcherReplica)
      || !isAnchorCandidate(env, entry.replicaKey, liveReplica)
      || Number(liveReplica.state.lastFinalizedJHeight) >= request.safeToBlock
      || !accountsUnchanged
      || liveReplica.state.config !== entry.replica.state.config
      // Parity with line 117: storage anchor applies strictly to unanchored lazy genesis entities.
      || boardHashes.get(entry.replicaKey) !== normalizeEntityRef(liveReplica.state.entityId)
    ) {
      request.emitDebug({ event: 'j_watch_anchor_stale_candidate', height: request.safeToBlock, replica: entry.replicaKey });
      return false;
    }
    liveStarts.push({ replicaKey: entry.replicaKey, replica: liveReplica, start: entry.start });
  }
  enqueueRuntimeInput(env, {
    runtimeTxs: [],
    entityInputs: liveStarts.map(({ replica, start }) => ({
      entityId: replica.state.entityId,
      signerId: replica.signerId,
      entityTxs: [buildJAnchorTx(env, replica.state, replica.signerId, start.header, start.values)],
    })),
  });
  session.pendingAnchor = { height: request.safeToBlock, replicaKeys: liveStarts.map(({ replicaKey }) => replicaKey) };
  request.emitDebug({ event: 'j_watch_anchor_enqueued', height: request.safeToBlock, replicas: session.pendingAnchor.replicaKeys });
  return true;
};
