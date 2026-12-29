import { MalformedEntityFrameInputError } from '../../processing/invariant-errors';
import { haltRuntimeFailure, rejectFailure } from "../../../../protocol/errors/failure-taxonomy";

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
  isCrossJurisdictionRouteParticipant,
  isSameCrossJurisdictionOpening,
  mergeCrossJurisdictionRoute,
  validateCrossJurisdictionLocalBinding,
  validateCrossJurisdictionRouteTransition,
} from '../../j-events-htlc/cross-jurisdiction-helpers';
import { crossJOpeningTimeError } from '../../../../extensions/cross-j/deadlines';
import { LIMITS } from '../../../../config/constants';
import { armCrossJurisdictionRoute, endCrossJurisdictionOpening, storeCrossJurisdictionRoute } from './route-lifetime';
import { openingWithoutRoom } from '../../../../account/consensus/opening-refusal';
import { normalizeEntityRef , findAccountKey } from '../../account-key';
import { prepareEntityTxState } from '../../../state-clone';
import { ensureEntityCollectionCandidate } from '../../../state/persistent-collection-map';
import { addMessage } from '../../../frame-events';
import { safeStringify } from '../../../../protocol/serialization';
import { assertCrossJurisdictionRouteTokensKnown, withoutRegistryEvidence } from './peer-route';
import type { AccountTx } from '../../../../types/account';
import type { CrossJurisdictionPullBinding, CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import type { ApplyEntityTxOptions } from '../../apply';
import type { AccountTxTarget } from '../account';
import {
  getCrossJurisdictionLocalUsdCapError,
  isCrossJurisdictionBookRiskRejection,
} from '../../../../extensions/cross-j/orderbook';
import { getPullLockAdmissionError } from '../../../../account/tx/handlers/settlement/pull';
import { crossJurisdictionOrderTermsError } from '../../../../extensions/cross-j/market';
import { queuedTokenDebit } from '../account/orderbook/same/pass';

type EntityTxOf<T extends EntityTx['type']> = Extract<EntityTx, { type: T }>;

type CrossJSetupResult = {
  newState: EntityState;
  outputs: EntityInput[];
  accountTxs?: AccountTxTarget[];
};

/**
 * Registration and Account proposal are deliberately separate Entity frames.
 * Runtime observes the actually committed post-frame Account work index and
 * creates H+1 causally. Doing that here lost the wake between proposal and
 * final commit for multi-signer Entities.
 */
const registeredAccountWork = (
  state: EntityState,
  accountTxs: AccountTxTarget[],
): CrossJSetupResult => {
  return {
    newState: state,
    accountTxs,
    outputs: [],
  };
};


const stateForEntityTx = (entityState: EntityState, options?: ApplyEntityTxOptions): EntityState =>
  prepareEntityTxState(entityState, options?.mutableFrameState);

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
  outputs: EntityInput[],
  role: 'source' | 'target',
): CrossJSetupResult => {
  if (route.status !== 'intent' || route.sourcePull || route.targetPull) {
    throw rejectFailure("CROSS_J_USER_AUTH_INTENT_INVALID", `CROSS_J_USER_AUTH_INTENT_INVALID:${route.orderId}`);
  }
  const timeError = crossJOpeningTimeError(route, deterministicEntityTimestamp(state, env));
  if (timeError) throw rejectFailure('CROSS_J_USER_AUTH_TIME', `CROSS_J_USER_AUTH_TIME:${route.orderId}:${timeError}`);
  if (role === 'source' && !findAccountKey(state, route.source.counterpartyEntityId)) {
    throw rejectFailure('CROSS_J_USER_AUTH_ACCOUNT_MISSING', `CROSS_J_USER_AUTH_ACCOUNT_MISSING:${route.orderId}`);
  }
  // Sibling-dispute fanout needs every participant's signer. Admitting a route
  // with a blank targetSignerId (or hub signer) lets DisputeStarted throw inside
  // j_event apply and permanently wedge the victim's watcher redelivery.
  const sourceSignerId = normalizeEntityRef(route.sourceSignerId || '');
  const sourceHubSignerId = normalizeEntityRef(route.sourceHubSignerId || '');
  const targetHubSignerId = normalizeEntityRef(route.targetHubSignerId || '');
  const targetSignerId = normalizeEntityRef(route.targetSignerId || '');
  if (!sourceSignerId) throw rejectFailure("CROSS_J_SOURCE_SIGNER_MISSING", `CROSS_J_SOURCE_SIGNER_MISSING:${route.orderId}`);
  if (!sourceHubSignerId) throw rejectFailure("CROSS_J_SOURCE_HUB_SIGNER_MISSING", `CROSS_J_SOURCE_HUB_SIGNER_MISSING:${route.orderId}`);
  if (!targetHubSignerId) throw rejectFailure("CROSS_J_TARGET_HUB_SIGNER_MISSING", `CROSS_J_TARGET_HUB_SIGNER_MISSING:${route.orderId}`);
  if (!targetSignerId) throw rejectFailure("CROSS_J_TARGET_SIGNER_MISSING", `CROSS_J_TARGET_SIGNER_MISSING:${route.orderId}`);
  // Opening consumed the first permission. A second one would let the same Pulls lock again after their secrets are public.
  if (state.crossJurisdictionSwaps?.has(route.orderId)) {
    throw rejectFailure('CROSS_J_USER_AUTH_ALREADY_OPENED', `CROSS_J_USER_AUTH_ALREADY_OPENED:${route.orderId}`);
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
    state.crossJurisdictionAuthorizations.set(
      route.orderId,
      cloneCrossJurisdictionRoute(route),
    );
    armCrossJurisdictionRoute(state, route);
  }
  if (role === 'source') {
    outputs.push(buildCrossJurisdictionEntityOutput(
      route.source.counterpartyEntityId,
      sourceHubSignerId,
      [{ type: 'prepareCrossJurisdictionSwap', data: { route: cloneCrossJurisdictionRoute(route) } }],
    ));
  }
  addMessage(
    state,
    existing
      ? `🌉 Cross-j swap ${route.orderId} auth retry re-emitted by ${role} user`
      : `🌉 Cross-j swap ${route.orderId} authorized by ${role} user`,
  );
  return { newState: state, outputs };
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
  outputs: EntityInput[],
): CrossJSetupResult => {
  if (route.status !== 'intent') {
    throw rejectFailure('CROSS_J_RAW_PREPARE_STATUS_INVALID', `CROSS_J_RAW_PREPARE_STATUS_INVALID:${route.orderId}:${route.status}`);
  }
  assertCrossJurisdictionRouteTokensKnown(route);
  const refusal = crossJurisdictionOrderTermsError(route);
  if (refusal) throw rejectFailure('CROSS_J_RAW_PREPARE_OFFER_INVALID', `CROSS_J_RAW_PREPARE_OFFER_INVALID:${refusal}`);
  const timeError = crossJOpeningTimeError(route, deterministicEntityTimestamp(state, env));
  if (timeError) {
    addMessage(state, `❌ Cross-j prepare ${route.orderId} blocked: ${timeError}`);
    return { newState: state, outputs };
  }
  const existing = state.crossJurisdictionSwaps?.get(route.orderId);
  if (
    existing
    && isCrossJurisdictionTerminalStatus(existing.status)
    && !existing.sourcePull
    && !existing.targetPull
  ) {
    if (materializedIntentBytes(route, existing) !== exactRouteBytes(existing)) {
      throw new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `CROSS_J_RAW_PREPARE_CONFLICT:${route.orderId}`);
    }
    // A certified retry can outlive the raw intent that Account dispute
    // start/finality cancelled. It carries no exposure and is absorbed only
    // when reconstructing the exact retired intent bytes.
    return { newState: state, outputs };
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
      addMessage(state, `🌉 Cross-j prepare ${route.orderId} already materialized; replay ignored`);
      return { newState: state, outputs };
    }
    throw new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `CROSS_J_RAW_PREPARE_AFTER_MATERIALIZATION:${route.orderId}`);
  }
  if (existing) {
    if (exactRouteBytes(existing) !== exactRouteBytes(route)) {
      throw new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `CROSS_J_RAW_PREPARE_CONFLICT:${route.orderId}`);
    }
    return { newState: state, outputs };
  }
  const placeError = waitingIntentPlaceError(state, route);
  if (placeError) {
    addMessage(state, `❌ Cross-j prepare ${route.orderId} blocked: ${placeError}`);
    return { newState: state, outputs };
  }
  storeCrossJurisdictionRoute(state, cloneCrossJurisdictionRoute(route));
  const firstValidator = state.config.validators[0];
  if (!firstValidator) throw haltRuntimeFailure("CROSS_J_SOURCE_HUB_PROPOSER_MISSING", `CROSS_J_SOURCE_HUB_PROPOSER_MISSING:${route.orderId}`);
  outputs.push({ entityId: state.entityId, signerId: firstValidator, entityTxs: [] });
  addMessage(state, `🌉 Cross-j swap ${route.orderId} awaiting source-hub proposer commitments`);
  return { newState: state, outputs };
};

const prepareMaterializedCrossJurisdictionRoute = (
  state: EntityState,
  preparedRoute: CrossJurisdictionSwapRoute,
): CrossJSetupResult => {
  const outputs: EntityInput[] = [];
  const existing = state.crossJurisdictionSwaps?.get(preparedRoute.orderId);
  const transitionError = validateCrossJurisdictionRouteTransition(existing, preparedRoute);
  if (transitionError) {
    addMessage(state, `❌ Cross-j prepare ${preparedRoute.orderId} blocked: ${transitionError}`);
    return { newState: state, outputs };
  }
  const publicPreparedRoute = cloneCrossJurisdictionRoute(preparedRoute);
  storeCrossJurisdictionRoute(state, mergeCrossJurisdictionRoute(existing, publicPreparedRoute));
  const readyRoute = { ...cloneCrossJurisdictionRoute(publicPreparedRoute), status: 'resting' as const };
  // Both Account legs originate in one committed Entity frame. Routing them
  // together prevents one sibling from observing a half-created swap.
  const register: EntityTx = { type: 'registerCrossJurisdictionSwap', data: { route: readyRoute } };
  outputs.push(
    buildCrossJurisdictionEntityOutput(readyRoute.source.counterpartyEntityId, readyRoute.sourceHubSignerId, [register]),
    buildCrossJurisdictionEntityOutput(readyRoute.target.entityId, readyRoute.targetHubSignerId, [register]),
  );
  addMessage(state, `🌉 Cross-j swap ${preparedRoute.orderId} paired source and target proposals requested by hub`);
  return { newState: state, outputs };
};

export const handlePrepareCrossJurisdictionSwapEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTxOf<'prepareCrossJurisdictionSwap'>,
  options?: ApplyEntityTxOptions,
): CrossJSetupResult => {
  // A same-stack route has no cross-J market; reject before storing an intent
  // whose later proposer materialization would otherwise halt the Runtime.
  if (normalizeEntityRef(entityTx.data.route.source.jurisdiction) === normalizeEntityRef(entityTx.data.route.target.jurisdiction)) {
    throw rejectFailure('DISTINCT_STACKS_REQUIRED');
  }
  let route: CrossJurisdictionSwapRoute;
  const newState = stateForEntityTx(entityState, options);
  const outputs: EntityInput[] = [];
  try {
    route = withCanonicalCrossJurisdictionRouteHash(entityTx.data.route);
  } catch (error) {
    addMessage(newState, `❌ Cross-j prepare invalid route: ${error instanceof Error ? error.message : String(error)}`);
    return { newState, outputs };
  }
  // Account swap_offer forbids colons. Reject the signed intent before user
  // authorization: otherwise lock admission can survive an evicted offer and
  // leave a financial cohort that transport must refuse to publish.
  if (route.orderId.includes(':')) {
    throw new MalformedEntityFrameInputError('prepareCrossJurisdictionSwap', `CROSS_J_ORDER_ID_INVALID:${route.orderId}`);
  }
  const localEntityId = normalizeEntityRef(newState.entityId);
  const sourceUserId = normalizeEntityRef(route.source.entityId);
  const targetUserId = normalizeEntityRef(route.target.counterpartyEntityId);
  const sourceHubId = normalizeEntityRef(route.source.counterpartyEntityId);
  if (localEntityId !== sourceUserId && localEntityId !== targetUserId && localEntityId !== sourceHubId) {
    addMessage(newState, `❌ Cross-j prepare ${route.orderId} wrong source hub`);
    return { newState, outputs };
  }
  const bindingError = validateCrossJurisdictionLocalBinding(newState, route);
  if (bindingError) {
    addMessage(newState, `❌ Cross-j prepare ${route.orderId} blocked: ${bindingError}`);
    return { newState, outputs };
  }
  const hasSourcePull = route.sourcePull !== undefined;
  const hasTargetPull = route.targetPull !== undefined;
  if (hasSourcePull !== hasTargetPull) {
    throw rejectFailure('CROSS_J_PREPARED_PAYLOAD_PARTIAL', `CROSS_J_PREPARED_PAYLOAD_PARTIAL:${route.orderId}`);
  }
  if (localEntityId === sourceUserId || localEntityId === targetUserId) {
    if (hasSourcePull) throw rejectFailure('CROSS_J_USER_AUTH_PREPARED_FORBIDDEN', `CROSS_J_USER_AUTH_PREPARED_FORBIDDEN:${route.orderId}`);
    return authorizeCrossJurisdictionIntent(
      env,
      newState,
      route,
      outputs,
      localEntityId === sourceUserId ? 'source' : 'target',
    );
  }
  if (hasSourcePull) {
    // Only the default proposer's materializeCrossJurisdictionSwap brings Pulls: here they would
    // commit hub collateral to ladder secrets this Hub never derived.
    addMessage(
      newState,
      `❌ Cross-j prepare ${route.orderId} rejected: prepared payloads require the hub proposer lane`,
    );
    return { newState, outputs };
  }
  return prepareRawCrossJurisdictionIntent(env, newState, route, outputs);
};

/** The proposer writes this command and may be late or wrong: that costs the command, never the Entity. */
const storedIntentFor = (state: EntityState, route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute => {
  const existing = state.crossJurisdictionSwaps?.get(route.orderId);
  // The order was forgotten while this command waited for its frame.
  if (!existing) throw rejectFailure('CROSS_J_MATERIALIZE_ROUTE_UNKNOWN', `CROSS_J_MATERIALIZE_ROUTE_UNKNOWN:${route.orderId}`);
  const isIntent = existing.status === 'intent' || isCrossJurisdictionTerminalStatus(existing.status);
  if (!isIntent || existing.sourcePull || existing.targetPull) {
    throw rejectFailure('CROSS_J_MATERIALIZE_INTENT_MISSING', `CROSS_J_MATERIALIZE_INTENT_MISSING:${route.orderId}`);
  }
  // The stored intent may already be a newer order with the same id.
  if (materializedIntentBytes(route, existing) !== exactRouteBytes(existing)) {
    throw rejectFailure('CROSS_J_MATERIALIZE_INTENT_MISMATCH', `CROSS_J_MATERIALIZE_INTENT_MISMATCH:${route.orderId}`);
  }
  return existing;
};

const validateMaterialization = (state: EntityState, route: CrossJurisdictionSwapRoute): CrossJurisdictionSwapRoute => {
  try {
    return validatePreparedCrossJurisdictionRoute(state, route);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw rejectFailure('CROSS_J_MATERIALIZE_ROUTE_INVALID', `CROSS_J_MATERIALIZE_ROUTE_INVALID:${route.orderId}:${detail}`);
  }
};

const evaluateLocalUsdCap = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
): { capExceeded: string } | { rejectError: string } | null => {
  try {
    const capError = getCrossJurisdictionLocalUsdCapError(state, route);
    if (!capError) return null;
    if (isCrossJurisdictionBookRiskRejection(capError)) return { capExceeded: capError };
    return { rejectError: capError };
  } catch (error) {
    return { rejectError: error instanceof Error ? error.message : String(error) };
  }
};

export const handleMaterializeCrossJurisdictionSwapEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'materializeCrossJurisdictionSwap'>,
  options?: ApplyEntityTxOptions,
): CrossJSetupResult => {
  const expectedProposer = normalizeEntityRef(entityState.config.validators[0] || '');
  const claimedProposer = normalizeEntityRef(entityTx.data.proposerSignerId);
  if (!expectedProposer || claimedProposer !== expectedProposer) {
    // A non-default board member's command: reject it, as clear.ts and Rust
    // validate_materialize_proposer do, instead of halting every validator.
    throw new MalformedEntityFrameInputError('materializeCrossJurisdictionSwap', `CROSS_J_MATERIALIZE_PROPOSER_INVALID:${claimedProposer || 'missing'}:${expectedProposer || 'missing'}`);
  }
  const existing = storedIntentFor(entityState, entityTx.data.route);
  const newState = stateForEntityTx(entityState, options);
  // An earlier J event of this frame may cancel the intent that input admission already materialized.
  if (existing.status !== 'intent') return { newState, outputs: [] };
  const prepared = validateMaterialization(entityState, entityTx.data.route);
  const capResult = evaluateLocalUsdCap(entityState, prepared);
  if (capResult) {
    if ('rejectError' in capResult) {
      throw rejectFailure(
        'CROSS_J_BOOK_USD_CAP_ERROR',
        `CROSS_J_BOOK_USD_CAP_ERROR:${prepared.orderId}:${capResult.rejectError}`,
      );
    }
    // The source/book Hub is the single opening coordinator and owns the
    // persisted authority price. Reject here, before it emits either Hub's
    // register command, so there can be no half-open Account proposal on the
    // target Runtime. Leave the route in 'intent'; the proposer skips over-cap
    // intents in appendDefaultProposerCrossJMaterializations so it never spins.
    addMessage(newState, `🌉 Cross-j materialization ${prepared.orderId} rejected before Account lock: ${capResult.capExceeded}`);
    return { newState, outputs: [] };
  }
  return prepareMaterializedCrossJurisdictionRoute(newState, prepared);
};

/** The opening of one leg, for the Account between this Hub and the user of that leg. */
const openingWork = (
  state: EntityState,
  route: CrossJurisdictionSwapRoute,
  leg: CrossJurisdictionPullBinding['leg'],
): AccountTxTarget & { tx: Extract<AccountTx, { type: 'cross_pull_lock' }> } => {
  const user = leg === 'source' ? route.source.entityId : route.target.counterpartyEntityId;
  const accountId = findAccountKey(state, user);
  // The route's user picks this Hub, so a missing Account is its refusal.
  if (!accountId) {
    throw rejectFailure('CROSS_J_REGISTER_ACCOUNT_MISSING', `CROSS_J_REGISTER_ACCOUNT_MISSING:${route.orderId}:${user}`);
  }
  return { accountId, tx: { type: 'cross_pull_lock', data: { leg, route: cloneCrossJurisdictionRoute(route) } } };
};

const requireOpeningRoute = (incoming: CrossJurisdictionSwapRoute): void => {
  // The route hash covers no progress, so a Hub learns traded amounts from the book only.
  if (!isCrossJurisdictionOpeningRoute(incoming)) {
    throw rejectFailure('CROSS_J_REGISTER_ROUTE_NOT_OPENING', `CROSS_J_REGISTER_ROUTE_NOT_OPENING:${incoming.orderId}`);
  }
  // Preserve the typed peer refusal before the checks that need both legs.
  if (!incoming.sourcePull || !incoming.targetPull) {
    throw rejectFailure('CROSS_J_REGISTER_OPENING_PULLS_MISSING', `CROSS_J_REGISTER_OPENING_PULLS_MISSING:${incoming.orderId}`);
  }
};

export const handleRegisterCrossJurisdictionSwapEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTxOf<'registerCrossJurisdictionSwap'>,
  options?: ApplyEntityTxOptions,
): CrossJSetupResult => {
  let route: CrossJurisdictionSwapRoute;
  const newState = stateForEntityTx(entityState, options);
  const incoming = entityTx.data.route;
  requireOpeningRoute(incoming);
  try {
    route = withoutRegistryEvidence(withCanonicalCrossJurisdictionRouteHash(incoming));
  } catch (error) {
    addMessage(newState, `❌ Cross-j register invalid route: ${error instanceof Error ? error.message : String(error)}`);
    return { newState, outputs: [] };
  }
  if (!isCrossJurisdictionRouteParticipant(newState.entityId, route)) {
    addMessage(newState, `❌ Cross-j register ${route.orderId} routed to non-participant entity`);
    return { newState, outputs: [] };
  }
  const bindingError = validateCrossJurisdictionLocalBinding(newState, route);
  if (bindingError) {
    addMessage(newState, `❌ Cross-j register ${route.orderId} blocked: ${bindingError}`);
    return { newState, outputs: [] };
  }
  assertCrossJurisdictionRouteTokensKnown(route);
  const localEntityId = normalizeEntityRef(newState.entityId);
  const sourceHubEntityId = normalizeEntityRef(route.source.counterpartyEntityId);
  const targetHubEntityId = normalizeEntityRef(route.target.entityId);
  const onSourceLeg = localEntityId === normalizeEntityRef(route.source.entityId) || localEntityId === sourceHubEntityId;
  const onTargetLeg = localEntityId === targetHubEntityId || localEntityId === normalizeEntityRef(route.target.counterpartyEntityId);
  if (onSourceLeg && onTargetLeg) {
    throw rejectFailure('CROSS_J_REGISTER_DUAL_LEG_INVALID', `CROSS_J_REGISTER_DUAL_LEG_INVALID:${route.orderId}:${localEntityId}`);
  }
  const existing = newState.crossJurisdictionSwaps?.get(route.orderId);
  // A route hash opens once: an Entity may already have forgotten one that can open no more.
  const transitionError = !existing
    ? crossJOpeningTimeError(route, newState.timestamp)
    : validateCrossJurisdictionRouteTransition(existing, route);
  if (transitionError) {
    addMessage(newState, `❌ Cross-j swap ${route.orderId} register blocked: ${transitionError}`);
    return { newState, outputs: [] };
  }
  // A repeat changes nothing: the Pulls and the Account work of the first registration stand.
  if (existing && existing.status !== 'intent' && existing.status !== 'target_prepared') {
    if (!isSameCrossJurisdictionOpening(existing, route)) {
      throw rejectFailure('CROSS_J_REGISTER_OPENING_CONFLICT', `CROSS_J_REGISTER_OPENING_CONFLICT:${route.orderId}`);
    }
    return { newState, outputs: [] };
  }
  const hubLeg = localEntityId === sourceHubEntityId ? 'source' : localEntityId === targetHubEntityId ? 'target' : undefined;
  if (hubLeg === 'source') {
    try {
      validatePreparedCrossJurisdictionRoute(newState, { ...cloneCrossJurisdictionRoute(route), status: 'target_prepared' });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw rejectFailure('CROSS_J_REGISTER_ROUTE_INVALID', `CROSS_J_REGISTER_ROUTE_INVALID:${route.orderId}:${detail}`);
    }
  }
  const opening = hubLeg && openingWork(newState, route, hubLeg);
  const account = opening && newState.accounts.get(opening.accountId);
  const pull = hubLeg && crossJurisdictionLegPull(route, hubLeg);
  if (opening && hubLeg) {
    const capResult = evaluateLocalUsdCap(newState, route);
    if (capResult) {
      if ('rejectError' in capResult) {
        throw rejectFailure(
          'CROSS_J_BOOK_USD_CAP_ERROR',
          `CROSS_J_BOOK_USD_CAP_ERROR:${route.orderId}:${capResult.rejectError}`,
        );
      }
      addMessage(newState, `❌ Cross-j register ${route.orderId} rejected before Account queue: ${capResult.capExceeded}`);
      storeCrossJurisdictionRoute(newState, mergeCrossJurisdictionRoute(existing, route));
      return { newState, outputs: endCrossJurisdictionOpening(newState, route.orderId, 'above-limit', undefined, options?.storageChanges) };
    }
  }
  if (opening && account && pull) {
    // Every opening and payment we queued earlier takes its capacity first.
    const queued = [
      ...(account.pendingFrame?.accountTxs ?? []),
      ...account.mempool,
      ...(env.accountAuthorityEntityStage?.stagedAccountTxs(opening.accountId) ?? []),
    ];
    const reserved = queuedTokenDebit(account, queued, pull.tokenId, pull.signedAmount < 0n);
    const admissionError = getPullLockAdmissionError(account.state, opening.tx, reserved);
    if (admissionError) {
      addMessage(newState, `❌ Cross-j register ${route.orderId} rejected before Account queue: ${admissionError}`);
      // The other Hub Entity may queue its half already, so both must know that the order is over.
      storeCrossJurisdictionRoute(newState, mergeCrossJurisdictionRoute(existing, route));
      return { newState, outputs: endCrossJurisdictionOpening(newState, route.orderId, openingWithoutRoom(opening.tx.data.leg), undefined, options?.storageChanges) };
    }
  }
  storeCrossJurisdictionRoute(newState, mergeCrossJurisdictionRoute(existing, route));
  addMessage(newState, `🌉 Cross-j swap ${route.orderId} registered`);

  if (!opening) return { newState, outputs: [] };
  return registeredAccountWork(newState, [opening]);
};
