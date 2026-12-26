import type { DisputeFinalizationEvidence, ValidatorJEventBlock } from '../../../types/jurisdiction-events';
import type { EntityInput, EntityReplica } from '../../../entity/types';
import type { RuntimeInput, RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { createStructuredLogger, shortId } from '../../../support/logger';
import {
  canonicalDisputeFinalizationEvidenceHash,
  canonicalJurisdictionEventsHash,
  getJEventJurisdictionRef,
} from '../../machine/event-observation';
import { markLocalJAuthorityRuntimeTx } from '../../machine/registration-evidence';
import {
  bindLocalJEventIngressSource,
} from './local-ingress-source';
import { rawEventToJEvents } from './j-event-payloads';
import { isEventRelevantToEntity } from './event-relevance';
import {
  isEntityReplicaRelevantToWatcher,
  requireWatcherJurisdictionReplica,
} from '../watcher/observe/watcher-replica';
import type { JEvent, JEventIngress } from '../types';

const log = createStructuredLogger('jadapter.event-observation');

export type EventBatchCounter = {
  value: number;
  _seenLogs?: { set: Set<string>; order: string[] };
  /** Keys first seen by an ingress attempt that has not been enqueued yet. */
  _stagedKeys?: string[];
};

export type JEventsRuntimeInputBuildResult = {
  input: RuntimeInput;
  evidenceEvents: JEventIngress[];
};

export type JEventsRuntimeInputOptions = {
  blockNumber: number;
  blockHash: string;
  adapterLabel: string;
  txCounter?: EventBatchCounter;
  emitSettledDebugEvents?: boolean;
  watcherDepositoryAddress?: string;
  watcherChainId?: number;
  localSourceReplica?: JReplica;
};

export const assertJEventIngressOpen = (
  env: RuntimeReplica,
  label: string,
): void => {
  if (!env.infrastructure?.persistenceQuiescing || env.scenarioMode) return;
  env.error?.('jurisdiction', 'J_EVENT_INGRESS_QUIESCING', { label });
  throw new Error(`J_EVENT_INGRESS_QUIESCING:${label}`);
};

const enrichDisputeBatchNonces = (
  events: JEventIngress[],
): JEventIngress[] => {
  const nonceByTxAndEntity = new Map<string, string>();
  for (const event of events) {
    if (event.name !== 'HankoBatchProcessed') continue;
    const txHash = String(event.transactionHash || '').toLowerCase();
    const entityId = String(event.args['entityId'] ?? '').toLowerCase();
    const nonce = event.args['nonce'];
    if (txHash && entityId && nonce !== undefined && nonce !== null) {
      nonceByTxAndEntity.set(`${txHash}:${entityId}`, String(nonce));
    }
  }
  return events.map(event => {
    if (event.name !== 'DisputeStarted' && event.name !== 'DisputeFinalized') {
      return event;
    }
    const nonce = nonceByTxAndEntity.get(
      `${String(event.transactionHash || '').toLowerCase()}:` +
      `${String(event.args['sender'] ?? '').toLowerCase()}`,
    );
    return nonce === undefined ? event : { ...event, args: { ...event.args, batchNonce: nonce } };
  });
};

const isReveal = ({ name }: JEventIngress): boolean => name === 'HashLadderRevealRegistered';
const revealDedupKey = ({ args }: JEventIngress): string =>
  `${String(args['ladderHash'])}:${Number(args['fillRatio']) === 0xffff ? 'full' : 'partial'}`;

/**
 * Consensus invariant: for any Entity E and block B > E.lastFinalizedJHeight, E's
 * delivered ValidatorJEventBlock (and eventsHash) depends only on (E, B, raw logs of B),
 * never on co-hosted Entities or their finality cursors. Therefore keepLastReveals MUST
 * run per-Entity AFTER isEventRelevantToEntity filtering.
 *
 * Within each contiguous segment between that Entity's DisputeFinalized events, keeping
 * the last partial (< 0xFFFF) and full (0xFFFF) reveal per ladderHash bounds a segment
 * to at most 2 reveals per slot (mirroring HashLadderRegistry's independent partial and
 * full channels) while preserving exact pre/post-finalization and same-block
 * late-partial-before-full semantics.
 */
const keepLastReveals = (events: JEventIngress[]): JEventIngress[] => {
  const result: JEventIngress[] = [];
  let segment: JEventIngress[] = [];
  const flushSegment = (): void => {
    if (segment.length === 0) return;
    const last = new Map(segment.filter(isReveal).map(event => [revealDedupKey(event), event]));
    for (const event of segment) {
      if (!isReveal(event) || last.get(revealDedupKey(event)) === event) result.push(event);
    }
    segment = [];
  };
  for (const event of events) {
    if (event.name === 'DisputeFinalized') {
      flushSegment();
      result.push(event);
    } else {
      segment.push(event);
    }
  }
  flushSegment();
  return result;
};

const resolveWatcher = (
  env: RuntimeReplica,
  options: JEventsRuntimeInputOptions,
): JReplica | undefined => {
  if (
    options.localSourceReplica &&
    (options.watcherDepositoryAddress || options.watcherChainId !== undefined)
  ) {
    throw new Error(`J_EVENT_LOCAL_SOURCE_SELECTOR_CONFLICT:${options.adapterLabel}`);
  }
  if (options.localSourceReplica) {
    return bindLocalJEventIngressSource(
      env,
      options.localSourceReplica,
      `${options.adapterLabel}:event-batch`,
    ).replica;
  }
  return options.watcherDepositoryAddress || options.watcherChainId !== undefined
    ? requireWatcherJurisdictionReplica(
        env,
        options.watcherDepositoryAddress,
        options.watcherChainId,
        'event-batch',
      )
    : undefined;
};

type Delivery = {
  entityId: string;
  signerId: string;
  jurisdictionRef: string;
  events: JEventIngress[];
};

const deliveryIdentity = (
  replicaKey: string,
  replica: EntityReplica,
): { entityId: string; signerId: string } => {
  const [keyEntityId, keySignerId] = replicaKey.split(':');
  return {
    entityId: String(replica.entityId || keyEntityId || '').toLowerCase(),
    signerId: String(replica.signerId || keySignerId || ''),
  };
};

const collectDeliveries = (
  env: RuntimeReplica,
  events: JEventIngress[],
  blockNumber: number,
  watcher: JReplica | undefined,
): Delivery[] => {
  const deliveries: Delivery[] = [];
  const watcherRef = watcher ? getJEventJurisdictionRef(watcher) : '';
  for (const [replicaKey, replica] of env.state.eReplicas) {
    if (watcher && !isEntityReplicaRelevantToWatcher(env, replica, watcher)) continue;
    const jurisdictionRef = getJEventJurisdictionRef(replica.state.config.jurisdiction);
    if (watcher && jurisdictionRef !== watcherRef) {
      throw new Error(
        `J_WATCHER_ENTITY_JURISDICTION_MISMATCH:event-batch` +
        `:watcher=${watcherRef}:entity=${jurisdictionRef}:replica=${replicaKey}`,
      );
    }
    const { entityId, signerId } = deliveryIdentity(replicaKey, replica);
    if (!entityId || !signerId || blockNumber <= Number(replica.state.lastFinalizedJHeight || 0)) continue;
    const relevant = keepLastReveals(events.filter(event => isEventRelevantToEntity(event, entityId)));
    if (relevant.length > 0) {
      deliveries.push({ entityId, signerId, jurisdictionRef, events: relevant });
    }
  }
  return deliveries;
};

/** Rebuild served-pair references even when Entity finality leads the durable
 * watcher cursor after a crash; delivery itself still suppresses old events. */
export const isJEventRelevantToWatcher = (
  env: RuntimeReplica,
  event: JEvent,
  watcher: JReplica,
): boolean => [...env.state.eReplicas.values()].some(replica =>
  isEntityReplicaRelevantToWatcher(env, replica, watcher)
    && isEventRelevantToEntity(event, replica.entityId));

/** Finalized events may rebuild references, but must never resolve or redeliver. */
export const isJEventDeliveredByWatcher = (env: RuntimeReplica, event: JEvent, watcher: JReplica): boolean =>
  collectDeliveries(env, [event], event.blockNumber, watcher).length > 0;

const evidenceEntries = (
  events: JEventIngress[],
  blockHash: string,
): Array<[string, JEventIngress]> =>
  events.map((event, index) => [
    event.transactionHash
      ? `${event.transactionHash.toLowerCase()}:${event.logIndex ?? event.name}:${index}`
      : `${event.blockHash ?? blockHash}:${event.name}:${index}`,
    event,
  ]);

const buildDelivery = (
  env: RuntimeReplica,
  delivery: Delivery,
  options: JEventsRuntimeInputOptions,
): { runtimeTx: RuntimeTx; evidence: Array<[string, JEventIngress]> } | null => {
  const events = delivery.events.flatMap(event =>
    rawEventToJEvents(event, delivery.entityId));
  if (events.length === 0) return null;
  const settled = events.filter(event => event.type === 'AccountSettled').length;
  if (options.emitSettledDebugEvents && settled > 0) {
    log.info('j_event.deliver_settled', {
      entityId: shortId(delivery.entityId, 8),
      signerId: shortId(delivery.signerId, 8),
      blockNumber: options.blockNumber,
      accountSettled: settled,
    });
    env.infrastructure?.p2p?.sendDebugEvent?.({
      level: 'info', code: 'REB_STEP', step: 4, status: 'ok',
      event: 'j_event_delivered', entityId: delivery.entityId,
      signerId: delivery.signerId, blockNumber: options.blockNumber,
      accountSettled: settled,
    });
  }
  if (options.txCounter) options.txCounter.value += 1;
  const disputeEvidence = delivery.events
    .map(event => event.disputeFinalizationEvidence)
    .filter((item): item is DisputeFinalizationEvidence => Boolean(item));
  const evidenceHash = disputeEvidence.length > 0
    ? canonicalDisputeFinalizationEvidenceHash(disputeEvidence)
    : undefined;
  const block: ValidatorJEventBlock = {
    jurisdictionRef: delivery.jurisdictionRef,
    jHeight: options.blockNumber,
    jBlockHash: options.blockHash.toLowerCase(),
    eventsHash: canonicalJurisdictionEventsHash(events),
    events,
    ...(evidenceHash ? { disputeFinalizationEvidenceHash: evidenceHash } : {}),
    ...(disputeEvidence.length > 0
      ? { disputeFinalizationEvidence: disputeEvidence }
      : {}),
  };
  const observeTx: Extract<RuntimeTx, { type: 'observeJRange' }> = {
    type: 'observeJRange',
    data: {
      entityId: delivery.entityId,
      signerId: delivery.signerId,
      jurisdictionRef: delivery.jurisdictionRef,
      scannedThroughHeight: options.blockNumber,
      tipBlockHash: options.blockHash.toLowerCase(),
      blocks: [block],
    },
  };
  return {
    runtimeTx: markLocalJAuthorityRuntimeTx(observeTx),
    evidence: evidenceEntries(delivery.events, options.blockHash),
  };
};

export const buildJEventObservationInput = (
  env: RuntimeReplica,
  rawEvents: JEventIngress[],
  options: JEventsRuntimeInputOptions,
): JEventsRuntimeInputBuildResult | null => {
  if (rawEvents.length === 0) return null;
  const runtimeTxs: RuntimeTx[] = [];
  const entityInputs: EntityInput[] = [];
  const evidence = new Map<string, JEventIngress>();
  const watcher = resolveWatcher(env, options);
  for (const delivery of collectDeliveries(
    env,
    enrichDisputeBatchNonces(rawEvents),
    options.blockNumber,
    watcher,
  )) {
    const built = buildDelivery(env, delivery, options);
    if (!built) continue;
    runtimeTxs.push(built.runtimeTx);
    for (const [key, event] of built.evidence) evidence.set(key, event);
  }
  if (runtimeTxs.length === 0) return null;
  // A local batch can fund a recipient hosted by another Runtime. Its reserve
  // log is receipt evidence for the API, never an input to our Entity. Without
  // it, mining after submit's immediate receipt read credits money but makes
  // the faucet report RESERVE_EVENT_MISSING. Unrelated transactions stay out.
  const localBatches = new Set([...evidence.values()].flatMap(event =>
    event.name === 'HankoBatchProcessed' && event.transactionHash
      ? [event.transactionHash.toLowerCase()] : []));
  for (const [key, event] of evidenceEntries(rawEvents.filter(event =>
    event.name === 'ReserveUpdated' && event.transactionHash
      && localBatches.has(event.transactionHash.toLowerCase())), options.blockHash)) {
    evidence.set(key, event);
  }
  return {
    input: {
      timestamp: Number.isFinite(options.blockNumber) && options.blockNumber > 0
        ? Math.floor(options.blockNumber)
        : 0,
      runtimeTxs,
      entityInputs,
    },
    evidenceEvents: [...evidence.values()],
  };
};

export { rawEventToJEvents };
