import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityReplica , EntityFrameEvent } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixCertificate } from '../../../types/jurisdiction-events';
import {
  ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES,
  MAX_ENTITY_FRAME_TX_BYTES,
  createEntityFrameWirePrefixMeter,
} from '../frame';
import { LIMITS } from '../../../config/constants';
import { getPrevFrameHash } from '../frame/lineage';
import { resolveEntityProposalTimestamp } from './clock';
import { entityLog } from '../entity-log';
import { timePerfPhase } from '../../../support/performance/profile';
import { countOp } from '../../../support/performance/op-counters';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import { collectHtlcContextKeys, createHtlcTxExpander } from '../../../books/pay/materialize-context';
import { materializeEntityInfraContext, proposalNeedsHtlcInfra, replayEntityContextsInstalled } from './infra-context';

const DUMMY_ROOT = `0x${'00'.repeat(32)}`;
const MAX_FIT_ATTEMPTS = 16;

const proposalWireMaxBytes = (): number =>
  LIMITS.MAX_FRAME_SIZE_BYTES
  - ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES
  - Math.floor(LIMITS.MAX_FRAME_SIZE_BYTES / 10);

const proposalWireTemplate = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  entityContext: EntityInfraContext,
  jPrefixCertificate: JPrefixCertificate | undefined,
) => ({
  prevFrameHash: getPrevFrameHash(replica.state),
  height: replica.state.height + 1,
  timestamp: resolveEntityProposalTimestamp(env, replica.state),
  events: [] as EntityFrameEvent[],
  entityId: replica.state.entityId,
  stateRoot: DUMMY_ROOT,
  authorityRoot: DUMMY_ROOT,
  entityContext,
  ...(jPrefixCertificate ? { jPrefixCertificate } : {}),
});

const nextWireFitCandidate = (
  candidate: number,
  requiredPrefixCount: number,
  bytes: number,
  txBytes: number,
  maxBytes: number,
): number => {
  const minCandidate = Math.max(1, requiredPrefixCount);
  const ratio = Math.min(maxBytes / bytes, MAX_ENTITY_FRAME_TX_BYTES / txBytes);
  const next = Math.min(candidate - 1, Math.floor(candidate * 0.9 * ratio));
  if (next >= minCandidate) return next;
  // Never declare the required prefix unfittable based on the 0.9 heuristic
  // before measuring the exact requiredPrefixCount itself.
  if (candidate > minCandidate) return minCandidate;
  throw new Error(
    requiredPrefixCount > 0
      ? `ENTITY_REQUIRED_TX_PREFIX_UNFITTABLE:${requiredPrefixCount}:${bytes}:${txBytes}`
      : txBytes > MAX_ENTITY_FRAME_TX_BYTES
      ? `ENTITY_FRAME_HEAD_TX_BYTE_LIMIT_EXCEEDED:${txBytes}:${MAX_ENTITY_FRAME_TX_BYTES}`
      : `ENTITY_FRAME_HEAD_WIRE_LIMIT_EXCEEDED:${bytes}:${maxBytes}`,
  );
};

type FittedProposal = { txs: EntityTx[]; entityContext: EntityInfraContext };

/** The longest FIFO prefix that this rule reaches and that fits with its own context: live and replay cut alike. */
const fitTxPrefix = async (
  { env, replica, proposalTxs, jPrefixCertificate }: EntityProposalWireBudgetParams,
  requiredPrefixCount: number,
  contextOf: (txs: EntityTx[]) => EntityInfraContext | Promise<EntityInfraContext>,
): Promise<FittedProposal & { bytes: number; contextBytes: number }> => {
  const maxBytes = proposalWireMaxBytes();
  const meter = createEntityFrameWirePrefixMeter(proposalTxs);
  // `selectEntityFrameTxsWithinByteBudget` already reduced this proposal to
  // the exact 5 MB tx prefix. Starting from it bounds expensive HTLC context
  // materialization without process-history hints that could change frame
  // boundaries after restart.
  let candidate = proposalTxs.length;
  for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
    const txs = proposalTxs.slice(0, candidate);
    const entityContext = await contextOf(txs);
    const measure = timePerfPhase(
      'entity.wireFit.measure',
      () => meter.forRest(proposalWireTemplate(env, replica, entityContext, jPrefixCertificate)),
    );
    const bytes = measure(candidate);
    const txBytes = meter.txBytes(candidate);
    if (bytes <= maxBytes && txBytes <= MAX_ENTITY_FRAME_TX_BYTES) {
      return { txs, entityContext, bytes, contextBytes: measure(0) };
    }
    candidate = nextWireFitCandidate(candidate, requiredPrefixCount, bytes, txBytes, maxBytes);
  }
  throw new Error('ENTITY_FRAME_WIRE_BUDGET_FIT_EXHAUSTED');
};

/** Replay already has the WAL context; still drop the tail that exceeded the live wire budget. */
const fitTxsToPersistedWireContext = async (
  params: EntityProposalWireBudgetParams,
  entityContext: EntityInfraContext,
  requiredPrefixCount: number,
): Promise<EntityTx[]> => {
  const { replica, proposalTxs: allTxs } = params;
  if (allTxs.length === 0) return allTxs;
  const { txs: fitted } = await fitTxPrefix(params, requiredPrefixCount, () => entityContext);
  const persistedKeys = new Set([
    ...entityContext.htlc.entries.map(entry => preparedHtlcBindingKey(entry.binding)),
    ...entityContext.htlc.originated.map(payment => payment.txHash),
  ]);
  const observedKeys = new Set<string>();
  // A payment may become effective only after several signed votes in this prefix.
  const expand = createHtlcTxExpander(replica.state);
  let compatiblePrefixCount = 0;
  let completePrefixCount = persistedKeys.size === 0 ? 0 : -1;
  for (let index = 0; index < allTxs.length; index += 1) {
    const tx = allTxs[index];
    if (!tx) throw new Error(`ENTITY_REPLAY_TX_PREFIX_GAP:${index}`);
    const keys = collectHtlcContextKeys(expand(tx));
    if (keys.some(key => !persistedKeys.has(key))) break;
    for (const key of keys) observedKeys.add(key);
    compatiblePrefixCount = index + 1;
    if (completePrefixCount < 0 && observedKeys.size === persistedKeys.size) {
      completePrefixCount = compatiblePrefixCount;
    }
  }
  if (observedKeys.size !== persistedKeys.size || completePrefixCount < 0) {
    throw new Error(
      `ENTITY_REPLAY_HTLC_PREFIX_MISSING:` +
      `expected=${persistedKeys.size}:observed=${observedKeys.size}`,
    );
  }
  const replayCount = Math.min(fitted.length, compatiblePrefixCount);
  if (replayCount < Math.max(requiredPrefixCount, completePrefixCount)) {
    throw new Error(
      `ENTITY_REPLAY_HTLC_PREFIX_UNFITTABLE:` +
      `required=${Math.max(requiredPrefixCount, completePrefixCount)}:fitted=${replayCount}`,
    );
  }
  return allTxs.slice(0, replayCount);
};

type EntityProposalWireBudgetParams = {
  env: EntityRuntimeContext;
  replica: EntityReplica;
  proposalTxs: EntityTx[];
  jPrefixCertificate?: JPrefixCertificate | undefined;
  /** Exact FIFO prefix ending at a Runtime-tagged atomic AccountInput. */
  requiredPrefixCount?: number;
};

const fitLiveEntityProposal = async (
  params: EntityProposalWireBudgetParams,
  requiredPrefixCount: number,
): Promise<FittedProposal> => timePerfPhase('entity.wireFit', async () => {
  const { env, replica, proposalTxs } = params;
  const contextOf = (txs: EntityTx[]) =>
    materializeEntityInfraContext(env, replica, txs, { usePersistedReplayContext: false });
  if (proposalTxs.length === 0) return { txs: proposalTxs, entityContext: await contextOf(proposalTxs) };
  const { txs, entityContext, bytes, contextBytes } = await fitTxPrefix(params, requiredPrefixCount, slice => {
    countOp('entity.wireFit.attempt', slice.length);
    return timePerfPhase('entity.wireFit.materialize', () => contextOf(slice));
  });
  if (requiredPrefixCount > 0 || txs.length >= 100 || txs.length < proposalTxs.length) {
    entityLog.info('proposal.wire_budget_fit', {
      entityId: replica.state.entityId,
      txs: txs.length,
      deferred: proposalTxs.length - txs.length,
      requiredPrefixCount,
      bytes,
      contextBytes,
      htlcEntries: entityContext.htlc.entries.length,
      originated: entityContext.htlc.originated.length,
      profiles: entityContext.gossipProfiles.length,
    });
  }
  return { txs, entityContext };
});

/**
 * WAL replay must keep the exact stored txs. Live proposal cuts the FIFO prefix
 * here, before apply, by the same rule replay uses; nothing is deferred after
 * apply, so a byte bound crossed later is a halt, not a smaller frame.
 *
 * Context size tracks the txs (HTLC routes → gossipProfiles). Measuring a
 * prefix against the full-mempool context underpacks; rematerialize then grow.
 */
export const fitEntityProposalToWireBudget = async (
  params: EntityProposalWireBudgetParams,
): Promise<FittedProposal & { replayed: boolean }> => {
  const { env, replica } = params;
  const requiredPrefixCount = params.requiredPrefixCount ?? 0;
  if (
    !Number.isSafeInteger(requiredPrefixCount) ||
    requiredPrefixCount < 0 ||
    requiredPrefixCount > params.proposalTxs.length
  ) {
    throw new Error(
      `ENTITY_WIRE_FIT_REQUIRED_PREFIX_INVALID:${requiredPrefixCount}:${params.proposalTxs.length}`,
    );
  }
  // Reuse the WAL context so replay does not rematerialize gossip/HTLC, but
  // still defer the mempool tail. Taking every current mempool tx here can
  // make live-head replica metadata diverge from the certified replay head.
  // An attempt without HTLC work reads State alone: replay derives the same context, also for an attempt that left no frame.
  // The WAL journals one context per committed proposer frame, keyed by replica and height, for external inputs and
  // for Runtime-derived account-work / immediate cross-J frames alike.
  if (replayEntityContextsInstalled(env) && proposalNeedsHtlcInfra(replica.state, params.proposalTxs)) {
    const entityContext = await materializeEntityInfraContext(env, replica, params.proposalTxs, {
      usePersistedReplayContext: true,
    });
    return {
      txs: await fitTxsToPersistedWireContext(params, entityContext, requiredPrefixCount),
      entityContext,
      replayed: true,
    };
  }
  return { ...await fitLiveEntityProposal(params, requiredPrefixCount), replayed: false };
};
