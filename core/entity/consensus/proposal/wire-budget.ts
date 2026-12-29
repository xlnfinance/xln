import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityReplica, EntityFrameEvent } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixCertificate } from '../../../types/jurisdiction-events';
import {
  ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES,
  createEntityFrameWirePrefixMeter,
} from '../frame';
import { LIMITS } from '../../../config/constants';
import { getPrevFrameHash } from '../frame/lineage';
import { resolveEntityProposalTimestamp } from './clock';
import { entityLog } from '../entity-log';
import { timePerfPhase } from '../../../support/performance/profile';
import { countOp } from '../../../support/performance/op-counters';
import { fitMeasuredEntityPrefix } from './wire-prefix';
import { materializeEntityInfraContext, proposalNeedsHtlcInfra, replayEntityContextsInstalled } from './infra-context';

const DUMMY_ROOT = `0x${'00'.repeat(32)}`;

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

type FittedProposal = { txs: EntityTx[]; entityContext: EntityInfraContext };

/** The longest FIFO prefix that this rule reaches and that fits with its own context: live and replay cut alike. */
const fitTxPrefix = async (
  { env, replica, proposalTxs, jPrefixCertificate, standingVotes }: EntityProposalWireBudgetParams,
  requiredPrefixCount: number,
  source: EntityInfraContext | ((txs: EntityTx[]) => Promise<EntityInfraContext>),
): Promise<FittedProposal & { bytes: number; contextBytes: number }> => {
  const maxBytes = proposalWireMaxBytes();
  const meter = createEntityFrameWirePrefixMeter(proposalTxs);
  let candidate = proposalTxs.length;
  while (true) {
    const txs = proposalTxs.slice(0, candidate);
    const entityContext = typeof source === 'function' ? await source(txs) : source;
    const measure = timePerfPhase(
      'entity.wireFit.measure',
      () => meter.forRest(proposalWireTemplate(env, replica, entityContext, jPrefixCertificate)),
    );
    const fit = fitMeasuredEntityPrefix({
      state: replica.state, txs, entityContext, requiredPrefixCount, maxBytes,
      ...(standingVotes ? { standingVotes } : {}),
      measure, txBytes: meter.txBytes, replayed: typeof source !== 'function',
    });
    if (fit.fits) {
      return {
        txs: fit.count === candidate ? txs : txs.slice(0, fit.count),
        entityContext,
        bytes: measure(fit.count),
        contextBytes: measure(0),
      };
    }
    candidate = fit.count;
  }
};

type EntityProposalWireBudgetParams = {
  env: EntityRuntimeContext;
  replica: EntityReplica;
  proposalTxs: EntityTx[];
  jPrefixCertificate?: JPrefixCertificate | undefined;
  /** Exact FIFO prefix ending at a Runtime-tagged atomic AccountInput. */
  requiredPrefixCount?: number;
  standingVotes?: ReadonlySet<EntityTx>;
};

const fitLiveEntityProposal = async (
  params: EntityProposalWireBudgetParams,
  requiredPrefixCount: number,
): Promise<FittedProposal> => timePerfPhase('entity.wireFit', async () => {
  const { env, replica, proposalTxs, standingVotes = new Set<EntityTx>() } = params;
  const contextOf = (txs: EntityTx[]) =>
    materializeEntityInfraContext(env, replica, txs, { usePersistedReplayContext: false, standingVotes });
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
 * A smaller candidate may need a new context. Replay has only the context
 * committed by the proposer and cannot fetch profiles for discarded payments.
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
      txs: (await fitTxPrefix(params, requiredPrefixCount, entityContext)).txs,
      entityContext,
      replayed: true,
    };
  }
  return { ...await fitLiveEntityProposal(params, requiredPrefixCount), replayed: false };
};
