import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import { halt, refuse } from '../../processing/failures';
import { deterministicEntityTimestamp } from '../../../../books/swap/cross-j/orderbook';
import {
  cloneCrossJurisdictionRoute,
  crossJurisdictionLegPull,
  isCrossJurisdictionTerminalStatus,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j/index';
import { isCrossJurisdictionOpeningRoute } from '../../../../extensions/cross-j/route-shape';
import { validatePreparedCrossJurisdictionRoute } from '../../../../extensions/cross-j/prepared-route';
import { buildCrossJurisdictionEntityOutput } from '../../j-events-htlc/cross-j-outputs';
import {
  isSameCrossJurisdictionOpening,
  mergeCrossJurisdictionRoute,
  validateCrossJurisdictionLocalBinding,
  validateCrossJurisdictionRouteTransition,
} from '../../j-events-htlc/cross-jurisdiction-helpers';
import { isCrossJurisdictionRouteParticipant } from '../../../../extensions/cross-j/boundary';
import { crossJOpeningTimeError } from '../../../../extensions/cross-j/deadlines';
import { LIMITS } from '../../../../config/constants';
import { armCrossJurisdictionRoute, endCrossJurisdictionOpening, storeCrossJurisdictionRoute } from './route-lifetime';
import { openingWithoutRoom } from '../../../../account/consensus/opening-refusal';
import { normalizeEntityRef , findAccountKey } from '../../account-key';
import { noteOnly, requireDefaultProposer, wakeLocalProposer } from '../../processing/results';
import { ensureEntityCollectionCandidate } from '../../../state/persistent-collection-map';
import { addMessage } from '../../../frame-events';
import { safeStringify } from '../../../../protocol/serialization';
import { assertCrossJurisdictionRouteTokensKnown, withoutRegistryEvidence } from './peer-route';
import type { AccountTx } from '../../../../types/account';
import type { CrossJurisdictionOpeningRefusal, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { EntityTxHandler, EntityTxReducerResult } from '../../apply';
import {
  getCrossJurisdictionLocalUsdCapError,
  isCrossJurisdictionBookRiskRejection,
} from '../../../../extensions/cross-j/orderbook';
import { getPullLockAdmissionError } from '../../../../account/tx/handlers/settlement/pull';
import { crossJurisdictionOrderTermsError } from '../../../../extensions/cross-j/market';
import { uncommittedAccountTxs } from '../../../../account/input/mempool';
import { queuedTokenDebit } from '../account/orderbook/same/pass';

const exactRouteBytes = (route: CrossJurisdictionSwapRoute): string =>
  safeStringify(cloneCrossJurisdictionRoute(route));

const materializedIntentBytes = (
  route: CrossJurisdictionSwapRoute,
  existing: CrossJurisdictionSwapRoute,
): string => {
  const intent = cloneCrossJurisdictionRoute(route);
  delete intent.sourcePull;
  delete intent.targetPull;
  intent.status = existing.status;
  intent.updatedAt = existing.updatedAt;
  return exactRouteBytes(intent);
};

const authorizeCrossJurisdictionIntent = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  role: 'source' | 'target',
): EntityTxReducerResult => {
  if (route.status !== 'intent' || route.sourcePull || route.targetPull) {
    throw refuse('CROSS_J_USER_AUTH_INTENT_INVALID', route.orderId);
  }
  const timeError = crossJOpeningTimeError(route, deterministicEntityTimestamp(state, env));
  if (timeError) throw refuse('CROSS_J_USER_AUTH_TIME', route.orderId, timeError);
  if (role === 'source' && !findAccountKey(state, route.source.counterpartyEntityId)) {
    throw refuse('CROSS_J_USER_AUTH_ACCOUNT_MISSING', route.orderId);
  }
  // Sibling-dispute fanout needs every participant's signer. Admitting a route
  // with a blank targetSignerId (or hub signer) lets DisputeStarted throw inside
  // j_event apply and permanently wedge the victim's watcher redelivery.
  for (const [code, signerId] of [
    ['CROSS_J_SOURCE_SIGNER_MISSING', route.sourceSignerId],
    ['CROSS_J_SOURCE_HUB_SIGNER_MISSING', route.sourceHubSignerId],
    ['CROSS_J_TARGET_HUB_SIGNER_MISSING', route.targetHubSignerId],
    ['CROSS_J_TARGET_SIGNER_MISSING', route.targetSignerId],
  ] as const) {
    if (!normalizeEntityRef(signerId || '')) throw refuse(code, route.orderId);
  }
  // Opening consumed the first permission. A second one would let the same Pulls lock again after their secrets are public.
  if (state.crossJurisdictionSwaps?.has(route.orderId)) {
    throw refuse('CROSS_J_USER_AUTH_ALREADY_OPENED', route.orderId);
  }
  state.crossJurisdictionAuthorizations = ensureEntityCollectionCandidate(
    state.crossJurisdictionAuthorizations,
    cloneCrossJurisdictionRoute,
  );
  const existing = state.crossJurisdictionAuthorizations.get(route.orderId);
  if (existing) {
    if (exactRouteBytes(existing) !== exactRouteBytes(route)) {
      throw new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `CROSS_J_USER_AUTH_CONFLICT:${route.orderId}`);
    }
    // Identical auth is an honest retry (lost certified command / late hub).
    // Re-emit the source→hub prepare; do not absorb as a silent no-op.
  } else {
    state.crossJurisdictionAuthorizations.set(route.orderId, cloneCrossJurisdictionRoute(route));
    armCrossJurisdictionRoute(state, route);
  }
  addMessage(
    state,
    existing
      ? `🌉 Cross-j swap ${route.orderId} auth retry re-emitted by ${role} user`
      : `🌉 Cross-j swap ${route.orderId} authorized by ${role} user`,
  );
  return {
    newState: state,
    outputs: role === 'target' ? [] : [buildCrossJurisdictionEntityOutput(
      route.source.counterpartyEntityId,
      route.sourceHubSignerId,
      [{ type: 'prepareCrossJurisdictionSwap', data: { route: cloneCrossJurisdictionRoute(route) } }],
    )],
  };
};

/** Why this user's Account may not leave one more order waiting for its Pulls, or null. */
const waitingIntentPlaceError = (state: EntityState, route: CrossJurisdictionSwapRoute): string | null => {
  const user = normalizeEntityRef(route.source.entityId);
  const accountId = findAccountKey(state, user);
  if (!accountId || state.accounts.get(accountId)?.status !== 'active') return 'source Account is not active';
  let waiting = 0;
  for (const stored of state.crossJurisdictionSwaps?.values() ?? []) {
    const opens = stored.status === 'intent' || stored.status === 'target_prepared';
    if (opens && normalizeEntityRef(stored.source.entityId) === user) waiting += 1;
  }
  return waiting >= LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS
    ? `too many waiting orders: max ${LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS}`
    : null;
};

/** The sender (the user's Runtime) controls the route: refusals are typed rejects. */
const prepareRawCrossJurisdictionIntent = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): EntityTxReducerResult => {
  const unchanged = { newState: state, outputs: [] };
  const conflict = (code: string) =>
    new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `${code}:${route.orderId}`);
  if (route.status !== 'intent') throw refuse('CROSS_J_RAW_PREPARE_STATUS_INVALID', route.orderId, route.status);
  assertCrossJurisdictionRouteTokensKnown(route);
  const refusal = crossJurisdictionOrderTermsError(route);
  if (refusal) throw refuse('CROSS_J_RAW_PREPARE_OFFER_INVALID', refusal);
  const timeError = crossJOpeningTimeError(route, deterministicEntityTimestamp(state, env));
  if (timeError) return noteOnly(state, `❌ Cross-j prepare ${route.orderId} blocked: ${timeError}`);
  const existing = state.crossJurisdictionSwaps?.get(route.orderId);
  if (
    existing
    && isCrossJurisdictionTerminalStatus(existing.status)
    && !existing.sourcePull
    && !existing.targetPull
  ) {
    if (materializedIntentBytes(route, existing) !== exactRouteBytes(existing)) {
      throw conflict('CROSS_J_RAW_PREPARE_CONFLICT');
    }
    // A certified retry can outlive the raw intent that Account dispute
    // start/finality cancelled. It carries no exposure and is absorbed only
    // when reconstructing the exact retired intent bytes.
    return unchanged;
  }
  if (existing?.sourcePull || existing?.targetPull) {
    // A duplicate raw intent for a route this hub already materialized is an
    // honest retry, not an attack: the submitter cannot observe our
    // materialization until the account-level offer surfaces, so it resends
    // while its own view still says "in flight". Throwing here fails the whole
    // Runtime input, which killed the hub process outright
    // (RUNTIME_ENTITY_INPUT_APPLY_FAILED -> RUNTIME_LOOP_ERROR) and took the
    // mesh down with it. Absorb the replay when it names the same route.
    //
    // `exactRouteBytes` cannot be used for this comparison: materialization
    // mutates the stored route (pulls attached, status advanced), so a stale
    // but legitimate intent never matches it byte for byte. The route hash is
    // the stable identity, and a mismatch still means a different route
    // reusing one orderId, which stays fatal.
    const storedHash = normalizeEntityRef(existing.routeHash || '');
    const replayHash = normalizeEntityRef(route.routeHash || '');
    if (storedHash && replayHash && storedHash === replayHash) {
      // Absorb the honest retry as a no-op and emit nothing. Re-announcing the
      // route here looked like the right way to converge the submitter's view,
      // but `appendDefaultProposerCrossJMaterializations` skips materialization
      // for any wake whose txs contain a registerCrossJurisdictionSwap - that
      // is its commit-phase guard. With the submitter retrying every
      // MARKET_MAKER_BOOTSTRAP_INTENT_RETRY_MS, the re-announcement landed in
      // nearly every wake and the route never left `intent` at all.
      //
      // The submitter does not need to be told: bootstrap progress is judged on
      // a route that actually advanced past `intent`, so it keeps retrying on
      // its own, and each retry is now a cheap no-op instead of a poisoned
      // commit phase.
      return noteOnly(state, `🌉 Cross-j prepare ${route.orderId} already materialized; replay ignored`);
    }
    throw conflict('CROSS_J_RAW_PREPARE_AFTER_MATERIALIZATION');
  }
  if (existing) {
    if (exactRouteBytes(existing) !== exactRouteBytes(route)) {
      throw conflict('CROSS_J_RAW_PREPARE_CONFLICT');
    }
    return unchanged;
  }
  const placeError = waitingIntentPlaceError(state, route);
  if (placeError) return noteOnly(state, `❌ Cross-j prepare ${route.orderId} blocked: ${placeError}`);
  storeCrossJurisdictionRoute(state, cloneCrossJurisdictionRoute(route));
  const outputs = wakeLocalProposer(state);
  if (outputs.length === 0) throw halt('CROSS_J_SOURCE_HUB_PROPOSER_MISSING', route.orderId);
  addMessage(state, `🌉 Cross-j swap ${route.orderId} awaiting source-hub proposer commitments`);
  return { newState: state, outputs };
};

const prepareMaterializedCrossJurisdictionRoute = (
  state: EntityState,
  prepared: CrossJurisdictionSwapRoute,
): EntityTxReducerResult => {
  const { orderId, source, target, sourceHubSignerId, targetHubSignerId } = prepared;
  const existing = state.crossJurisdictionSwaps?.get(orderId);
  const transitionError = validateCrossJurisdictionRouteTransition(existing, prepared);
  if (transitionError) return noteOnly(state, `❌ Cross-j prepare ${orderId} blocked: ${transitionError}`);
  storeCrossJurisdictionRoute(state, mergeCrossJurisdictionRoute(existing, prepared));
  // Both Account legs originate in one committed Entity frame. Routing them
  // together prevents one sibling from observing a half-created swap.
  const readyRoute = { ...cloneCrossJurisdictionRoute(prepared), status: 'resting' as const };
  const register: EntityTx = { type: 'registerCrossJurisdictionSwap', data: { route: readyRoute } };
  addMessage(state, `🌉 Cross-j swap ${orderId} paired source and target proposals requested by hub`);
  return {
    newState: state,
    outputs: [
      buildCrossJurisdictionEntityOutput(source.counterpartyEntityId, sourceHubSignerId, [register]),
      buildCrossJurisdictionEntityOutput(target.entityId, targetHubSignerId, [register]),
    ],
  };
};

export const handlePrepareCrossJurisdictionSwapEntityTx: EntityTxHandler<'prepareCrossJurisdictionSwap'> = (
  newState,
  { type, data },
  env,
) => {
  // A same-stack route has no cross-J market; reject before storing an intent
  // whose later proposer materialization would otherwise halt the Runtime.
  if (normalizeEntityRef(data.route.source.jurisdiction) === normalizeEntityRef(data.route.target.jurisdiction)) {
    throw refuse('DISTINCT_STACKS_REQUIRED');
  }
  let route: CrossJurisdictionSwapRoute;
  try {
    route = withCanonicalCrossJurisdictionRouteHash(data.route);
  } catch (error) {
    return noteOnly(newState, `❌ Cross-j prepare invalid route: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { orderId } = route;
  // Account swap_offer forbids colons. Reject the signed intent before user
  // authorization: otherwise lock admission can survive an evicted offer and
  // leave a financial cohort that transport must refuse to publish.
  if (orderId.includes(':')) throw new MalformedEntityFrameInputError(type, `CROSS_J_ORDER_ID_INVALID:${orderId}`);
  const local = normalizeEntityRef(newState.entityId);
  const userRole = local === normalizeEntityRef(route.source.entityId) ? 'source'
    : local === normalizeEntityRef(route.target.counterpartyEntityId) ? 'target' : undefined;
  if (!userRole && local !== normalizeEntityRef(route.source.counterpartyEntityId)) {
    return noteOnly(newState, `❌ Cross-j prepare ${orderId} wrong source hub`);
  }
  const bindingError = validateCrossJurisdictionLocalBinding(newState, route);
  if (bindingError) return noteOnly(newState, `❌ Cross-j prepare ${orderId} blocked: ${bindingError}`);
  const isPrepared = route.sourcePull !== undefined;
  if (isPrepared !== (route.targetPull !== undefined)) throw refuse('CROSS_J_PREPARED_PAYLOAD_PARTIAL', orderId);
  if (userRole) {
    if (isPrepared) throw refuse('CROSS_J_USER_AUTH_PREPARED_FORBIDDEN', orderId);
    return authorizeCrossJurisdictionIntent(env, newState, route, userRole);
  }
  // Only the default proposer's materializeCrossJurisdictionSwap brings Pulls: here they would
  // commit hub collateral to ladder secrets this Hub never derived.
  return isPrepared
    ? noteOnly(newState, `❌ Cross-j prepare ${orderId} rejected: prepared payloads require the hub proposer lane`)
    : prepareRawCrossJurisdictionIntent(env, newState, route);
};

/** The proposer writes this command and may be late or wrong: that costs the command, never the Entity. */
const storedIntentFor = (state: EntityState, route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute => {
  const existing = state.crossJurisdictionSwaps?.get(route.orderId);
  // The order was forgotten while this command waited for its frame.
  if (!existing) throw refuse('CROSS_J_MATERIALIZE_ROUTE_UNKNOWN', route.orderId);
  const isIntent = existing.status === 'intent' || isCrossJurisdictionTerminalStatus(existing.status);
  if (!isIntent || existing.sourcePull || existing.targetPull) {
    throw refuse('CROSS_J_MATERIALIZE_INTENT_MISSING', route.orderId);
  }
  // The stored intent may already be a newer order with the same id.
  if (materializedIntentBytes(route, existing) !== exactRouteBytes(existing)) {
    throw refuse('CROSS_J_MATERIALIZE_INTENT_MISMATCH', route.orderId);
  }
  return existing;
};

const requirePreparedRoute = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  code: 'CROSS_J_MATERIALIZE_ROUTE_INVALID' | 'CROSS_J_REGISTER_ROUTE_INVALID',
): CrossJurisdictionSwapRoute => {
  try {
    return validatePreparedCrossJurisdictionRoute(state, route);
  } catch (error) {
    throw refuse(code, route.orderId, error instanceof Error ? error.message : String(error));
  }
};

/** A valid order can exceed a book limit. Invalid inputs instead cost the command alone. */
const localCapRefusal = (state: EntityState, route: CrossJurisdictionSwapRoute): string | null => {
  let reason: string | null;
  try {
    reason = getCrossJurisdictionLocalUsdCapError(state, route);
  } catch (error) {
    throw refuse('CROSS_J_BOOK_USD_CAP_ERROR', route.orderId, error instanceof Error ? error.message : String(error));
  }
  if (reason && !isCrossJurisdictionBookRiskRejection(reason)) {
    throw refuse('CROSS_J_BOOK_USD_CAP_ERROR', route.orderId, reason);
  }
  return reason;
};

export const handleMaterializeCrossJurisdictionSwapEntityTx: EntityTxHandler<'materializeCrossJurisdictionSwap'> = (
  newState,
  { type, data },
) => {
  requireDefaultProposer(newState, type, 'CROSS_J_MATERIALIZE_PROPOSER_INVALID', data.proposerSignerId);
  const existing = storedIntentFor(newState, data.route);
  // An earlier J event of this frame may cancel the intent that input admission already materialized.
  if (existing.status !== 'intent') return { newState, outputs: [] };
  const prepared = requirePreparedRoute(newState, data.route, 'CROSS_J_MATERIALIZE_ROUTE_INVALID');
  const capError = localCapRefusal(newState, prepared);
  if (capError) {
    // The source/book Hub is the single opening coordinator and owns the
    // persisted authority price. Reject here, before it emits either Hub's
    // register command, so there can be no half-open Account proposal on the
    // target Runtime. Missing price is intentionally represented by null and
    // remains permissionless.
    addMessage(newState, `🌉 Cross-j materialization ${prepared.orderId} rejected before Account lock: ${capError}`);
    return { newState, outputs: [] };
  }
  return prepareMaterializedCrossJurisdictionRoute(newState, prepared);
};

const requireOpeningRoute = (incoming: CrossJurisdictionSwapRoute): void => {
  // The route hash covers no progress, so a Hub learns traded amounts from the book only.
  if (!isCrossJurisdictionOpeningRoute(incoming)) throw refuse('CROSS_J_REGISTER_ROUTE_NOT_OPENING', incoming.orderId);
  // Preserve the typed peer refusal before the checks that need both legs.
  if (!incoming.sourcePull || !incoming.targetPull) {
    throw refuse('CROSS_J_REGISTER_OPENING_PULLS_MISSING', incoming.orderId);
  }
};

/** Why this Hub cannot lock its leg now, or undefined. The order then ends in both Hub Entities. */
const hubOpeningRefusal = (
  env: EntityRuntimeContext,
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  accountId: string,
  tx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
): { error: string; reason: CrossJurisdictionOpeningRefusal } | undefined => {
  const { leg } = tx.data;
  const capError = localCapRefusal(state, route);
  if (capError) return { error: capError, reason: 'above-limit' };
  const account = state.accounts.get(accountId);
  const pull = crossJurisdictionLegPull(route, leg);
  if (!account || !pull) return undefined;
  // Every opening and payment we queued earlier takes its capacity first.
  const queued = uncommittedAccountTxs(account, env.accountAuthorityEntityStage?.stagedAccountTxs(accountId));
  const reserved = queuedTokenDebit(account, queued, pull.tokenId, pull.signedAmount < 0n);
  const error = getPullLockAdmissionError(account.state, tx, reserved);
  return error ? { error, reason: openingWithoutRoom(leg) } : undefined;
};

/**
 * Registration and Account proposal are deliberately separate Entity frames.
 * Runtime observes the actually committed post-frame Account work index and
 * creates H+1 causally. Doing that here lost the wake between proposal and
 * final commit for multi-signer Entities.
 */
export const handleRegisterCrossJurisdictionSwapEntityTx: EntityTxHandler<'registerCrossJurisdictionSwap'> = (
  newState,
  { data: { route: incoming } },
  env,
  options,
): EntityTxReducerResult => {
  requireOpeningRoute(incoming);
  let route: CrossJurisdictionSwapRoute;
  try {
    route = withoutRegistryEvidence(withCanonicalCrossJurisdictionRouteHash(incoming));
  } catch (error) {
    return noteOnly(newState, `❌ Cross-j register invalid route: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { orderId, source, target } = route;
  if (!isCrossJurisdictionRouteParticipant(route, newState.entityId)) {
    return noteOnly(newState, `❌ Cross-j register ${orderId} routed to non-participant entity`);
  }
  const local = normalizeEntityRef(newState.entityId);
  const sourceHub = local === normalizeEntityRef(source.counterpartyEntityId);
  const targetHub = local === normalizeEntityRef(target.entityId);
  const onSource = sourceHub || local === normalizeEntityRef(source.entityId);
  const onTarget = targetHub || local === normalizeEntityRef(target.counterpartyEntityId);
  if (onSource && onTarget) throw refuse('CROSS_J_REGISTER_DUAL_LEG_INVALID', orderId, local);
  const bindingError = validateCrossJurisdictionLocalBinding(newState, route);
  if (bindingError) return noteOnly(newState, `❌ Cross-j register ${orderId} blocked: ${bindingError}`);
  assertCrossJurisdictionRouteTokensKnown(route);
  const existing = newState.crossJurisdictionSwaps?.get(orderId);
  // A route hash opens once: an Entity may already have forgotten one that can open no more.
  const transitionError = !existing
    ? crossJOpeningTimeError(route, newState.timestamp)
    : validateCrossJurisdictionRouteTransition(existing, route);
  if (transitionError) return noteOnly(newState, `❌ Cross-j swap ${orderId} register blocked: ${transitionError}`);
  // A repeat changes nothing: the Pulls and the Account work of the first registration stand.
  if (existing && existing.status !== 'intent' && existing.status !== 'target_prepared') {
    if (!isSameCrossJurisdictionOpening(existing, route)) throw refuse('CROSS_J_REGISTER_OPENING_CONFLICT', orderId);
    return { newState, outputs: [] };
  }

  const leg = sourceHub ? 'source' : targetHub ? 'target' : undefined;
  if (!leg) {
    storeCrossJurisdictionRoute(newState, mergeCrossJurisdictionRoute(existing, route));
    return noteOnly(newState, `🌉 Cross-j swap ${orderId} registered`);
  }
  const user = leg === 'source' ? source.entityId : target.counterpartyEntityId;
  const accountId = findAccountKey(newState, user);
  // The route's user picks this Hub, so a missing Account is its refusal.
  if (!accountId) throw refuse('CROSS_J_REGISTER_ACCOUNT_MISSING', orderId, user);
  if (leg === 'source') {
    requirePreparedRoute(newState, { ...route, status: 'target_prepared' }, 'CROSS_J_REGISTER_ROUTE_INVALID');
  }
  const tx: AccountTx = { type: 'cross_pull_lock', data: { leg, route: cloneCrossJurisdictionRoute(route) } };
  const refusal = hubOpeningRefusal(env, newState, route, accountId, tx);
  // The other Hub Entity may queue its half already, so both must know that the order is over.
  storeCrossJurisdictionRoute(newState, mergeCrossJurisdictionRoute(existing, route));
  if (refusal) {
    addMessage(newState, `❌ Cross-j register ${orderId} rejected before Account queue: ${refusal.error}`);
    const outputs = endCrossJurisdictionOpening(newState, orderId, refusal.reason, undefined, options?.storageChanges);
    return { newState, outputs };
  }
  addMessage(newState, `🌉 Cross-j swap ${orderId} registered`);
  return { newState, outputs: [], accountTxs: [{ accountId, tx }] };
};
