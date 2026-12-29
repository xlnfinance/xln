import type { JPrefixAttestation } from '../../../types/jurisdiction-events';
import type { EntityInput, EntityReplica } from '../../../entity/types';
import type { RuntimeReplica, RuntimeInput, RuntimeTx } from '../../../runtime/types';
import { JURISDICTION } from '../../../config/constants';
import { enqueueRuntimeInput } from '../../../runtime/mempool/input-queue';
import { carryJScanTip, dropCarriedJScanTips } from '../../../runtime/mempool/j-scan-carry';
import { createStructuredLogger, shortId } from '../../../support/logger';
import { getJEventJurisdictionRef } from '../../machine/event-observation';
import { recordValidatorJHistory } from '../../machine/local-history';
import { isSingleSignerEntity } from '../../../entity/consensus/replica-validation';
import {
  buildLocalJPrefixAttestation,
  getLocalJPrefixAttestableHeight,
  hasCurrentRoundJPrefixAttestation,
  hasDueLocalJPrefixAdvance,
  hasSignedCurrentRoundJPrefixAttestation,
} from '../../machine/history/j-prefix-consensus';
import { getNextAuthority, recordReplicaJHistory } from '../../../entity/consensus/authority/board-activation';
import { markLocalJAuthorityRuntimeTx } from '../../machine/registration-evidence';
import {
  applyJHistoryRangeIngressTransform,
} from './ingress-transform';
import {
  assertJEventIngressOpen,
} from './event-observation';
import {
  isEntityReplicaRelevantToWatcher,
  needsSigningBoundaries,
  requireWatcherJurisdictionReplica,
} from '../watcher/observe/watcher-replica';
import { buildWatcherCursorTx } from '../watcher/observe/watcher-cursor';

const log = createStructuredLogger('jadapter.history-ingress');

type ObserveJRangeTx = Extract<RuntimeTx, { type: 'observeJRange' }>;

export type JHistoryRangeRuntimeInput = {
  input: RuntimeInput;
  /** Replicas whose authenticated local scan observation must become durable. */
  scannedReplicaKeys: string[];
  /** Header-only pages below the checkpoint interval; never Runtime work on their own. */
  carriedScanTips: Array<{ replicaKey: string; tx: ObserveJRangeTx }>;
};

type JHistoryRangeScope = 'watcher' | 'observed';

const mergeJPrefixAttestationInputs = (
  observed: EntityInput['jPrefixAttestations'],
  range: EntityInput['jPrefixAttestations'],
): Map<string, JPrefixAttestation> | undefined => {
  if (!observed && !range) return undefined;
  const merged = new Map(observed || []);
  for (const [signerId, attestation] of range || []) {
    if (merged.has(signerId)) {
      throw new Error(`J_HISTORY_RANGE_PREFIX_ATTESTATION_DUPLICATE:${signerId}`);
    }
    merged.set(signerId, attestation);
  }
  return merged;
};

export const appendJHistoryRange = (
  observedInput: RuntimeInput,
  rangeInput: RuntimeInput | null,
): RuntimeInput => {
  if (!rangeInput) return observedInput;
  const merged = new Map<string, EntityInput>();
  for (const input of observedInput.entityInputs || []) {
    merged.set(`${String(input.entityId).toLowerCase()}:${String(input.signerId).toLowerCase()}`, input);
  }
  for (const range of rangeInput.entityInputs) {
    const key = `${String(range.entityId).toLowerCase()}:${String(range.signerId).toLowerCase()}`;
    const observation = merged.get(key);
    if (!observation) {
      merged.set(key, range);
      continue;
    }
    const jPrefixAttestations = mergeJPrefixAttestationInputs(
      observation.jPrefixAttestations,
      range.jPrefixAttestations,
    );
    merged.set(key, {
      ...observation,
      ...range,
      entityTxs: [...(observation.entityTxs || []), ...(range.entityTxs || [])],
      ...(jPrefixAttestations ? { jPrefixAttestations } : {}),
    });
  }
  return {
    ...observedInput,
    timestamp: Math.max(
      Number(observedInput.timestamp ?? 0),
      Number(rangeInput.timestamp ?? 0),
    ),
    runtimeTxs: [...observedInput.runtimeTxs, ...rangeInput.runtimeTxs],
    entityInputs: [...merged.values()],
    ...(observedInput.jInputs || rangeInput.jInputs
      ? { jInputs: [...(observedInput.jInputs || []), ...(rangeInput.jInputs || [])] }
      : {}),
  };
};

const combineRuntimeInputs = (inputs: RuntimeInput[]): RuntimeInput | null => {
  let combined: RuntimeInput | null = null;
  for (const input of inputs) combined = combined ? appendJHistoryRange(combined, input) : input;
  return combined;
};

const buildScanTipObservation = (
  env: RuntimeReplica,
  replicaKey: string,
  replica: EntityReplica,
  current: EntityReplica['jHistory'],
  data: ObserveJRangeTx['data'],
) => {
  // Join only touching pages. Validate overlaps before compacting the WAL
  // input to the boundaries this signer actually needs.
  const prior = env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data;
  const carried = prior?.coveredFrom !== undefined
    ? [...(prior.headers ?? []), { jHeight: prior.scannedThroughHeight, jBlockHash: prior.tipBlockHash }]
    : prior?.headers ?? [];
  if (prior?.coveredFrom !== undefined && data.coveredFrom !== undefined &&
      prior.coveredFrom <= data.scannedThroughHeight + 1 && prior.scannedThroughHeight + 1 >= data.coveredFrom) {
    data = { ...data, coveredFrom: Math.min(prior.coveredFrom, data.coveredFrom) };
  }
  const allHeaders = [
    ...carried.filter(
      header => header.jHeight > replica.state.lastFinalizedJHeight && header.jHeight <= data.scannedThroughHeight,
    ),
    ...(data.headers ?? []),
  ];
  const checked = recordValidatorJHistory(current, { ...data, headers: allHeaders }, replica.state);
  const unique = [...new Map(allHeaders.map(header => [header.jHeight, header])).values()];
  const base = replica.state.lastFinalizedJHeight;
  const step = JURISDICTION.JBLOCK_LIVENESS_INTERVAL;
  const lastEvent = [...checked.eventBlocks.keys()].reduce((height, next) =>
    next <= data.scannedThroughHeight ? Math.max(next, height) : height, base);
  const needed = new Set([base + 1, base + step, lastEvent + 1, data.scannedThroughHeight - data.scannedThroughHeight % step]);
  const headers = data.coveredFrom === undefined ? unique : unique.filter(header =>
    needsSigningBoundaries(replica) && header.jHeight < data.scannedThroughHeight && needed.has(header.jHeight));
  const { headers: _inputHeaders, ...body } = data;
  const completeData = { ...body, ...(headers.length ? { headers } : {}) };
  const scannedHistory = data.coveredFrom === undefined ? checked : recordValidatorJHistory(current, completeData, replica.state);
  const addsHeader = (height: number): boolean =>
    scannedHistory.blockHashes.get(height) !== current?.blockHashes.get(height);
  const changed =
    !current ||
    current.scannedThroughHeight !== scannedHistory.scannedThroughHeight ||
    current.contiguousThroughHeight !== scannedHistory.contiguousThroughHeight ||
    current.tipBlockHash !== scannedHistory.tipBlockHash ||
    addsHeader(data.scannedThroughHeight) ||
    headers.some(header => addsHeader(header.jHeight));
  const scanTipObservation: ObserveJRangeTx | null = changed
    ? { type: 'observeJRange', data: completeData }
    : null;
  return { scannedHistory, scanTipObservation };
};

export function buildJHistoryRangeRuntimeInput(
  env: RuntimeReplica,
  newlyObservedInputs: RuntimeInput[],
  scannedThroughHeight: number,
  tipBlockHash: string,
  depositoryAddress?: string,
  headers: Array<{ jHeight: number; jBlockHash: string }> = [],
  chainId?: number,
  scope: JHistoryRangeScope = 'watcher',
  coveredFrom?: number,
): JHistoryRangeRuntimeInput | null {
  if (!Number.isSafeInteger(scannedThroughHeight) || scannedThroughHeight <= 0) {
    throw new Error(`J_HISTORY_RANGE_INVALID_SCANNED_HEIGHT:${String(scannedThroughHeight)}`);
  }
  if (!String(tipBlockHash || '').trim()) throw new Error('J_HISTORY_RANGE_TIP_HASH_MISSING');
  const watcherReplica = depositoryAddress || chainId !== undefined
    ? requireWatcherJurisdictionReplica(env, depositoryAddress, chainId, 'history-range')
    : undefined;
  const watcherJurisdictionRef = watcherReplica ? getJEventJurisdictionRef(watcherReplica) : '';
  const observationsByReplica = new Map<string, Array<Extract<RuntimeTx, { type: 'observeJRange' }>>>();
  for (const runtimeInput of newlyObservedInputs) {
    for (const tx of runtimeInput.runtimeTxs || []) {
      if (tx.type !== 'observeJRange') continue;
      const key = `${String(tx.data.entityId).toLowerCase()}:${String(tx.data.signerId).toLowerCase()}`;
      observationsByReplica.set(key, [...(observationsByReplica.get(key) || []), tx]);
    }
  }

  const runtimeTxs: RuntimeTx[] = [];
  const entityInputs: EntityInput[] = [];
  const scannedReplicaKeys: string[] = [];
  const carriedScanTips: JHistoryRangeRuntimeInput['carriedScanTips'] = [];
  for (const [replicaKey, replica] of env.state.eReplicas.entries()) {
    if (watcherReplica && !isEntityReplicaRelevantToWatcher(env, replica, watcherReplica)) continue;
    const entityId = String(replica.state.entityId || replica.entityId || '').toLowerCase();
    const signerId = String(replica.signerId || '').toLowerCase();
    if (!entityId || !signerId) continue;
    const key = `${entityId}:${signerId}`;
    // A transaction receipt proves only the entities named by its events. It
    // cannot advance an unrelated entity's empty J range because the receipt
    // API does not carry the source jurisdiction. In a multi-J runtime with
    // deterministic deployments, doing so would copy chain A's block hash into
    // chain B's Entity history. Long-lived watchers are different: they pass an
    // exact (chainId, Depository) selector and may advance every matching Entity.
    if (scope === 'observed' && !observationsByReplica.has(key)) continue;
    const baseHeight = Number(replica.state.lastFinalizedJHeight || 0);
    const observations = observationsByReplica.get(key) || [];
    if (scannedThroughHeight <= baseHeight) continue;
    // Replaying another seat's earlier empty page must not replace a longer
    // live carry. Semantic observations still go through overlap validation.
    const prior = env.infrastructure?.carriedJScanTips?.get(replicaKey)?.data;
    if (!observations.length && coveredFrom !== undefined && prior?.coveredFrom !== undefined &&
        prior.coveredFrom <= coveredFrom && prior.scannedThroughHeight > scannedThroughHeight) continue;
    // Measure from the last recorded scan, not Entity finality: an idle Entity
    // never advances finality, so the latter would checkpoint every poll after 100.
    const lastRecordedScan = Math.max(baseHeight, replica.jHistory?.contiguousThroughHeight ?? baseHeight);
    const scanCheckpointDue = scannedThroughHeight - lastRecordedScan >= JURISDICTION.JBLOCK_LIVENESS_INTERVAL;
    const jurisdictionRef = getJEventJurisdictionRef(replica.state.config.jurisdiction);
    if (watcherReplica && jurisdictionRef !== watcherJurisdictionRef) {
      throw new Error(
        `J_WATCHER_ENTITY_JURISDICTION_MISMATCH:history-range` +
        `:watcher=${watcherJurisdictionRef}:entity=${jurisdictionRef}:replica=${replicaKey}`,
      );
    }
    let tentativeHistory = replica.jHistory;
    for (const observation of observations) {
      tentativeHistory = recordValidatorJHistory(tentativeHistory, observation.data, replica.state);
    }
    const { scannedHistory, scanTipObservation } = buildScanTipObservation(env, replicaKey, replica, tentativeHistory, {
      entityId,
      signerId,
      jurisdictionRef,
      scannedThroughHeight,
      tipBlockHash: String(tipBlockHash).toLowerCase(),
      ...(coveredFrom !== undefined ? { coveredFrom } : {}),
      ...(headers.length > 0 ? { headers } : {}),
      blocks: [],
    });
    if (scanTipObservation) tentativeHistory = scannedHistory;
    // What the seat becomes with this page: another board ends its open votes and may make it ask before it votes.
    const observed = { ...replica };
    recordReplicaJHistory(env, observed, tentativeHistory);
    const { replica: authorityReplica, activationHeight, stalled } = getNextAuthority(env, observed);
    // An incoming seat votes once, for the activation of its board.
    const activationVoted = activationHeight !== null && hasSignedCurrentRoundJPrefixAttestation(authorityReplica);
    const hasDuePrefixAdvance = !stalled && !activationVoted &&
      (activationHeight !== null || hasDueLocalJPrefixAdvance(replica.state, tentativeHistory));
    const hasDueJWork = observations.length > 0 || hasDuePrefixAdvance;
    if (!hasDueJWork && !scanTipObservation) continue;
    if (!hasDueJWork && scanTipObservation && !scanCheckpointDue) {
      // Header-only progress below the checkpoint interval is not Runtime work:
      // one WAL frame per poll made an idle wallet grow per block per chain.
      // It is carried and must still reach the WAL before the next financial
      // input, or a new 50-block HTLC ages past a peer's head; the Runtime
      // frame builder attaches it in front of that input (see j-scan-carry).
      carriedScanTips.push({ replicaKey, tx: markLocalJAuthorityRuntimeTx(scanTipObservation) });
      continue;
    }
    if (scanTipObservation) runtimeTxs.push(markLocalJAuthorityRuntimeTx(scanTipObservation));
    scannedReplicaKeys.push(replicaKey);
    if (!hasDuePrefixAdvance) continue;
    if (!tentativeHistory) throw new Error(`J_HISTORY_DUE_WITHOUT_HISTORY:${replicaKey}`);
    const alreadyAttested = activationHeight === null && (isSingleSignerEntity(replica.state)
      ? hasCurrentRoundJPrefixAttestation({ ...replica, jHistory: tentativeHistory })
      : hasSignedCurrentRoundJPrefixAttestation(replica));
    if (alreadyAttested) continue;
    if (activationHeight === null && getLocalJPrefixAttestableHeight(replica.state, tentativeHistory) === null) {
      log.debug('j_prefix.attestation_deferred', {
        entity: shortId(entityId),
        baseHeight: replica.state.lastFinalizedJHeight,
        scannedThroughHeight: tentativeHistory.scannedThroughHeight,
        reason: 'authenticated_headers_incomplete',
      });
      continue;
    }
    const attestation = buildLocalJPrefixAttestation(env, authorityReplica, tentativeHistory, activationHeight ?? undefined);
    if (!attestation) continue;
    entityInputs.push({
      entityId,
      signerId,
      jPrefixAttestations: new Map([[signerId, attestation]]),
    });
  }
  // A signed round may already contain the vote. Still wait for the
  // observed input's local WAL write before fetching the next range.
  if (scannedReplicaKeys.length === 0 && carriedScanTips.length === 0) return null;
  return {
    input: { runtimeTxs, entityInputs },
    scannedReplicaKeys: scannedReplicaKeys.sort(),
    carriedScanTips,
  };
}

export function enqueueJHistoryRange(
  env: RuntimeReplica,
  newlyObservedInputs: RuntimeInput[],
  scannedThroughHeight: number,
  tipBlockHash: string,
  depositoryAddress?: string,
  headers: Array<{ jHeight: number; jBlockHash: string }> = [],
  chainId?: number,
  coveredFrom?: number,
  cursorMode: 'afterFinality' | 'withRange' = 'afterFinality',
): { scannedReplicaKeys: string[] } {
  // This is the final common boundary for both RPC and BrowserVM watchers.
  // Outer poll cancellation checks reduce wasted I/O, but only this guard can
  // prove that no authenticated empty range is queued after quiesce begins.
  assertJEventIngressOpen(env, 'history-range');
  const ingress = applyJHistoryRangeIngressTransform({
    scannedThroughHeight,
    tipBlockHash,
    headers,
  });
  const built = buildJHistoryRangeRuntimeInput(
    env,
    newlyObservedInputs,
    ingress.scannedThroughHeight,
    ingress.tipBlockHash,
    depositoryAddress,
    ingress.headers,
    chainId,
    'watcher',
    coveredFrom,
  );
  const observedInput = combineRuntimeInputs(newlyObservedInputs);
  const input = observedInput
    ? appendJHistoryRange(observedInput, built?.input ?? null)
    : built?.input ?? null;
  // BrowserVM observes an already mined block. Admit its history and cursor together or retry both.
  // RPC commits its conservative cursor separately, only after Entity finality.
  if (input) {
    const advance = cursorMode === 'withRange' && (observedInput || built?.scannedReplicaKeys.length);
    const cursor = advance ? buildWatcherCursorTx(env, scannedThroughHeight, depositoryAddress, chainId) : undefined;
    enqueueRuntimeInput(env, cursor ? {
      ...input,
      ...(input.timestamp ? { timestamp: Math.max(input.timestamp, scannedThroughHeight) } : {}),
      runtimeTxs: [...input.runtimeTxs, cursor],
    } : input);
  }
  if (!built) return { scannedReplicaKeys: [] };
  // An enqueued page starts at or below the carried page and reaches further.
  dropCarriedJScanTips(env, built.scannedReplicaKeys);
  for (const { replicaKey, tx } of built.carriedScanTips) carryJScanTip(env, replicaKey, tx);
  return { scannedReplicaKeys: built.scannedReplicaKeys };
}
