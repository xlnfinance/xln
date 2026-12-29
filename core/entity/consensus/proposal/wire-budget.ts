import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityReplica , EntityFrameEvent } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixCertificate } from '../../../types/jurisdiction-events';
import {
  ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES,
  MAX_ENTITY_FRAME_TX_BYTES,
  createEntityFrameWirePrefixMeter,
  type EntityFrameWirePrefixMeter,
} from '../frame';
import { LIMITS } from '../../../config/constants';
import { getPrevFrameHash } from '../frame/lineage';
import { resolveEntityProposalTimestamp } from './clock';
import { entityLog } from '../entity-log';
import { timePerfPhase } from '../../../support/performance/profile';
import { countOp } from '../../../support/performance/op-counters';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import {
  collectHtlcContextKeys,
  expandEffectiveHtlcFrameTxsWithOwners,
} from '../../../books/pay/materialize-context';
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

type FramePrefixInput = Readonly<{
  env: EntityRuntimeContext;
  replica: EntityReplica;
  proposalTxs: EntityTx[];
  jPrefixCertificate: JPrefixCertificate | undefined;
  meter: EntityFrameWirePrefixMeter;
  requiredPrefixCount: number;
  standingVotes: ReadonlySet<EntityTx>;
}>;

/** The longest prefix whose exact bytes fit next to this context. Bytes only grow with the count. */
const countTxsWithinWire = (input: FramePrefixInput, entityContext: EntityInfraContext): number => {
  const measure = input.meter.forRest(
    proposalWireTemplate(input.env, input.replica, entityContext, input.jPrefixCertificate),
  );
  const maxBytes = proposalWireMaxBytes();
  let low = 0;
  let high = input.proposalTxs.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(middle) <= maxBytes && input.meter.txBytes(middle) <= MAX_ENTITY_FRAME_TX_BYTES) low = middle;
    else high = middle - 1;
  }
  return low;
};

type ContextNeed = { payments: string[]; inbound: string[]; mayBeUnprepared: boolean };

/** HTLC facts that each top-level transaction needs, one entry for each draft that it approves. */
const readContextNeeds = (input: FramePrefixInput): ReadonlyMap<EntityTx, ReadonlyMap<string, ContextNeed>> => {
  const needs = new Map<EntityTx, Map<string, ContextNeed>>();
  // Expand the whole list once and in order: the votes that fill a quorum bring the payments of the draft.
  for (const { tx, owner, draftId } of expandEffectiveHtlcFrameTxsWithOwners(input.replica.state, input.proposalTxs)) {
    const keys = collectHtlcContextKeys(tx);
    if (keys.length === 0) continue;
    const ofOwner = needs.get(owner) ?? new Map<string, ContextNeed>();
    needs.set(owner, ofOwner);
    const need = ofOwner.get(draftId ?? '')
      ?? { payments: [], inbound: [], mayBeUnprepared: draftId !== undefined && input.standingVotes.has(owner) };
    ofOwner.set(draftId ?? '', need);
    (tx.type === 'htlcPayment' ? need.payments : need.inbound).push(...keys);
  }
  return needs;
};

/**
 * The longest prefix that needs nothing outside of this context, and the shortest one that uses all of it.
 * An inbound lock may arrive twice, as an exact repeat. An originated payment pays once: its second copy starts the
 * part that this context was not made for.
 */
const countTxsWithinContext = (
  input: FramePrefixInput,
  { htlc }: EntityInfraContext,
): Readonly<{ compatible: number; complete: number }> => {
  const inbound = new Set(htlc.entries.map(entry => preparedHtlcBindingKey(entry.binding)));
  const originated = new Set(htlc.originated.map(payment => payment.txHash));
  const unseen = new Set([...inbound, ...originated]);
  const expected = unseen.size;
  const needs = readContextNeeds(input);
  let compatible = 0;
  let complete = 0;
  prefix: for (const owner of input.proposalTxs) {
    for (const { payments, inbound: locks, mayBeUnprepared } of needs.get(owner)?.values() ?? []) {
      const available = new Set(payments).size === payments.length
        && payments.every(key => originated.has(key)) && locks.every(key => inbound.has(key));
      if (!available && mayBeUnprepared) continue;
      if (!available) break prefix;
      for (const key of payments) originated.delete(key);
      for (const key of [...payments, ...locks]) if (unseen.delete(key)) complete = compatible + 1;
    }
    compatible += 1;
  }
  if (unseen.size > 0) {
    throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_MISSING:expected=${expected}:observed=${expected - unseen.size}`);
  }
  return { compatible, complete };
};

/**
 * Which transactions a frame with this context holds. The journal keeps the context but not the count, so the live
 * proposer and replay must both get it from here: a live frame that stopped at any other prefix has another hash.
 */
const fitTxsToContext = (input: FramePrefixInput, entityContext: EntityInfraContext): EntityTx[] => {
  if (input.proposalTxs.length === 0) return input.proposalTxs;
  const { compatible, complete } = countTxsWithinContext(input, entityContext);
  const count = Math.min(countTxsWithinWire(input, entityContext), compatible);
  const required = Math.max(1, input.requiredPrefixCount, complete);
  if (count < required) throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_UNFITTABLE:required=${required}:fitted=${count}`);
  return input.proposalTxs.slice(0, count);
};

type EntityProposalWireBudgetParams = {
  env: EntityRuntimeContext;
  replica: EntityReplica;
  proposalTxs: EntityTx[];
  jPrefixCertificate?: JPrefixCertificate | undefined;
  usePersistedReplayContext: boolean;
  wirePrefixMeter?: EntityFrameWirePrefixMeter;
  /** Exact FIFO prefix ending at a Runtime-tagged atomic AccountInput. */
  requiredPrefixCount?: number;
  /** Votes that stay in the frame although the payments of their draft cannot be prepared. */
  standingVotes?: ReadonlySet<EntityTx>;
};

const fitLiveEntityProposal = async (
  params: EntityProposalWireBudgetParams,
  requiredPrefixCount: number,
  standingVotes: ReadonlySet<EntityTx>,
): Promise<{ txs: EntityTx[]; entityContext: EntityInfraContext; replayed: false }> =>
  timePerfPhase('entity.wireFit', async () => {
    const { env, replica } = params;
    const allTxs = params.proposalTxs;
    if (allTxs.length === 0) {
      return {
        txs: allTxs,
        entityContext: await materializeEntityInfraContext(env, replica, allTxs, {
          usePersistedReplayContext: false,
        }),
        replayed: false,
      };
    }
    const rest = (entityContext: EntityInfraContext) =>
      proposalWireTemplate(env, replica, entityContext, params.jPrefixCertificate);
    const maxBytes = proposalWireMaxBytes();
    const measurePrefix = params.wirePrefixMeter ?? createEntityFrameWirePrefixMeter(allTxs);
    measurePrefix.txBytes(allTxs.length);
    // `selectEntityFrameTxByteBudgetWithMeter` already reduced this proposal to
    // the exact 5 MB tx prefix. Starting from it bounds expensive HTLC context
    // materialization without process-history hints that could change frame
    // boundaries after restart.
    let candidate = allTxs.length;
    for (let attempt = 0; attempt < MAX_FIT_ATTEMPTS; attempt += 1) {
      const slice = allTxs.slice(0, candidate);
      countOp('entity.wireFit.attempt', slice.length);
      const entityContext = await timePerfPhase(
        'entity.wireFit.materialize',
        () => materializeEntityInfraContext(env, replica, slice, { usePersistedReplayContext: false, standingVotes }),
      );
      const measureBoundPrefix = timePerfPhase(
        'entity.wireFit.measure',
        () => measurePrefix.forRest(rest(entityContext)),
      );
      const bytes = measureBoundPrefix(candidate);
      const txBytes = measurePrefix.txBytes(candidate);
      if (bytes <= maxBytes && txBytes <= MAX_ENTITY_FRAME_TX_BYTES) {
        // The search only finds a context that fits. The context then says which transactions go with it.
        const txs = candidate === allTxs.length ? slice : fitTxsToContext({
          env, replica, proposalTxs: allTxs, jPrefixCertificate: params.jPrefixCertificate,
          meter: measurePrefix, requiredPrefixCount, standingVotes,
        }, entityContext);
        if (requiredPrefixCount > 0 || slice.length >= 100 || slice.length < allTxs.length) {
          entityLog.info('proposal.wire_budget_fit', {
            entityId: replica.state.entityId,
            txs: txs.length,
            deferred: allTxs.length - txs.length,
            requiredPrefixCount,
            bytes,
            contextBytes: measureBoundPrefix(0),
            htlcEntries: entityContext.htlc.entries.length,
            originated: entityContext.htlc.originated.length,
            profiles: entityContext.gossipProfiles.length,
          });
        }
        return { txs, entityContext, replayed: false };
      }
      candidate = nextWireFitCandidate(candidate, requiredPrefixCount, bytes, txBytes, maxBytes);
    }
    throw new Error('ENTITY_FRAME_WIRE_BUDGET_FIT_EXHAUSTED');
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
): Promise<{ txs: EntityTx[]; entityContext: EntityInfraContext; replayed: boolean }> => {
  const { env, replica, jPrefixCertificate, usePersistedReplayContext } = params;
  const requiredPrefixCount = params.requiredPrefixCount ?? 0;
  const standingVotes = params.standingVotes ?? new Set<EntityTx>();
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
  if (
    usePersistedReplayContext && replayEntityContextsInstalled(env) && proposalNeedsHtlcInfra(replica.state, params.proposalTxs)
  ) {
    const entityContext = await materializeEntityInfraContext(env, replica, params.proposalTxs, {
      usePersistedReplayContext: true,
    });
    return {
      txs: fitTxsToContext({
        env, replica, proposalTxs: params.proposalTxs, jPrefixCertificate,
        meter: params.wirePrefixMeter ?? createEntityFrameWirePrefixMeter(params.proposalTxs),
        requiredPrefixCount, standingVotes,
      }, entityContext),
      entityContext,
      replayed: true,
    };
  }
  return fitLiveEntityProposal(params, requiredPrefixCount, standingVotes);
};
