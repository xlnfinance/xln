import { createBook, recordAcceptedUsdAskPrice } from '../../../core/books/swap/core';
import { normalizeSwapOfferForOrderbook } from '../../../core/books/swap/swap-execution';
import { createOrderbookExtState } from '../../../core/books/swap/types';
import { admitOrderbookOfferForMatching } from '../../../core/entity/consensus/account/orderbook-admission';
import { readEntityFrameEvents } from '../../../core/entity/frame-events';
import { getEntityAccountForWrite } from '../../../core/entity/state/persistent-account-map';
import { applyEntityTx } from '../../../core/entity/tx/apply';
import { validateEntityTx } from '../../../core/entity/tx-validation';
import type { EntityState } from '../../../core/entity/types';
import {
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../core/extensions/cross-j';
import { crossJOpeningEnd } from '../../../core/extensions/cross-j/deadlines';
import type { CrossJurisdictionSwapRoute } from '../../../core/types/cross-jurisdiction';
import type { EntityTx } from '../../../core/types/entity-tx';
import {
  NOW, SOURCE_HUB, SOURCE_HUB_SIGNER, SOURCE_USER, SOURCE_USER_SIGNER,
  TARGET_HUB, TARGET_HUB_SIGNER, TARGET_USER,
  baseRoute, collection, env, filledRoute, preparedRoute, state,
} from './group-d';

type Route = CrossJurisdictionSwapRoute;
type Case = { name: string; initial: EntityState; tx: EntityTx; usdAsk?: bigint };
const SEED = 'cross-j-entity-kinds-refusals-v1';
const OTHER = `0x${'99'.repeat(32)}`;

/** The same route after its owner changed some terms and signed it again. */
const reissued = (route: Route, terms: Partial<Route>): Route => {
  const { routeHash: _hash, ...rest } = route;
  return withCanonicalCrossJurisdictionRouteHash({ ...rest, ...terms });
};
const materialized = (intent: Route, now = NOW): Route =>
  buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: SEED, now });
/** The route hash does not cover the Pulls. */
const otherPull = (route: Route): Route => ({ ...route, targetPull: { ...route.targetPull!, pullId: OTHER } });
const resting = (route: Route = preparedRoute()): Route => ({ ...route, status: 'resting' });
const sourceHub = (route?: Route): EntityState => state(SOURCE_HUB, SOURCE_HUB_SIGNER, SOURCE_USER, route);
const targetHub = (route?: Route): EntityState => state(TARGET_HUB, TARGET_HUB_SIGNER, TARGET_USER, route);
/** The same Hub after its Account with `user` froze. */
const frozen = (value: EntityState, user: string): EntityState => {
  getEntityAccountForWrite(value.accounts, user)!.status = 'disputed';
  return value;
};
const prepare = (route: Route): EntityTx => ({ type: 'prepareCrossJurisdictionSwap', data: { route } });
const register = (route: Route): EntityTx => ({ type: 'registerCrossJurisdictionSwap', data: { route } });
const ORDER = baseRoute().orderId;
const admit = (): EntityTx => ({ type: 'admitCrossJurisdictionBookOrder', data: { orderId: ORDER } });
const remove = (): EntityTx => ({ type: 'removeCrossJurisdictionBookOrder', data: { orderId: ORDER } });
const notice = (fields: Partial<Extract<EntityTx, { type: 'crossJurisdictionFillNotice' }>['data']> = {}): EntityTx => ({
  type: 'crossJurisdictionFillNotice',
  data: {
    orderId: ORDER, fillSeq: 0, cumulativeExecutionSourceAmount: 0n, cumulativeExecutionTargetAmount: 0n,
    cancelRemainder: true, ...fields,
  },
});
const clear = (orderId: string): EntityTx =>
  ({ type: 'requestCrossJurisdictionClear', data: { orderId, cancelRemainder: true } });
const materialize = (route: Route): EntityTx =>
  ({ type: 'materializeCrossJurisdictionSwap', data: { proposerSignerId: SOURCE_HUB_SIGNER, route } });

const capCase = (name: string, tokenId: number, amount: bigint, usdAsk?: bigint): Case => {
  const base = baseRoute();
  const intent = reissued(base, { source: { ...base.source, tokenId, amount } });
  const initial = sourceHub(intent);
  if (usdAsk !== undefined) {
    const ext = createOrderbookExtState({
      entityId: SOURCE_HUB,
      name: 'Cap Hub',
      spreadDistribution: { makerBps: 0, takerBps: 10_000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
      referenceTokenId: 1,
      usdQuoteAuthorityEntityId: SOURCE_HUB,
      minTradeSize: 0n,
      supportedPairs: ['1/2'],
    });
    const book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 100, stpPolicy: 1 });
    ext.books.set('1/2', recordAcceptedUsdAskPrice(book, usdAsk));
    initial.orderbookExt = ext;
  }
  return { name, initial, tx: materialize(materialized(intent)), ...(usdAsk === undefined ? {} : { usdAsk }) };
};

/** Commands the input decoder must drop before any handler sees them. */
const malformed = (): Case[] => {
  const { updatedAt: _updatedAt, ...noUpdate } = baseRoute();
  const { routeHash: _routeHash, ...noHash } = baseRoute();
  const bad = (name: string, type: string, data: Record<string, unknown>): Case =>
    ({ name: `malformed-${name}`, initial: sourceHub(), tx: { type, data } as unknown as EntityTx });
  return [
    bad('prepare-without-route', 'prepareCrossJurisdictionSwap', {}),
    bad('prepare-without-update-time', 'prepareCrossJurisdictionSwap', { route: noUpdate }),
    bad('prepare-without-hash', 'prepareCrossJurisdictionSwap', { route: noHash }),
    bad('register-unknown-field', 'registerCrossJurisdictionSwap', { route: { ...baseRoute(), extra: 1 } }),
    bad('admit-without-order', 'admitCrossJurisdictionBookOrder', {}),
    bad('admit-with-route', 'admitCrossJurisdictionBookOrder', { orderId: 'a', route: baseRoute() }),
    bad('clear-bad-route', 'requestCrossJurisdictionClear', { orderId: 'a', route: {} }),
    bad('fill-without-amounts', 'crossJurisdictionFillNotice', { orderId: 'a', fillSeq: 1 }),
    bad('remove-without-order', 'removeCrossJurisdictionBookOrder', {}),
  ];
};

const cases = (): Case[] => {
  const base = baseRoute();
  const retired: Route = { ...base, status: 'cancelled', updatedAt: NOW - 1 };
  const unknownToken = reissued(base, { source: { ...base.source, tokenId: 60_000 } });
  const foreign = reissued(base, { source: { ...base.source, jurisdiction: `stack:5:${`0x${'77'.repeat(20)}`}` } });
  const foreignSigner = reissued(base, { sourceHubSignerId: SOURCE_USER_SIGNER });
  const moreGive = reissued(base, { source: { ...base.source, amount: 2_000n } });
  // The target Hub keeps the book when its chain id is the lower one.
  const atTargetHub = reissued(base, { source: { ...base.source, jurisdiction: `stack:9999:0x${'77'.repeat(20)}` } });
  const remote = resting(materialized(atTargetHub));
  const { status, fillSeq, cumulativeFillRatio, executionSourceAmount, executionTargetAmount } = filledRoute();
  const filled = { ...remote, status, fillSeq, cumulativeFillRatio, executionSourceAmount, executionTargetAmount } as Route;
  const signer = reissued(preparedRoute(), { targetHubSignerId: SOURCE_USER_SIGNER });
  const far = resting(materialized(reissued(base, { createdAt: NOW + 86_400_000 + 1 })));
  const tooLate = crossJOpeningEnd(base);
  const afterOpening = (value: EntityState): EntityState => Object.assign(value, { timestamp: tooLate });
  const pulls = materialized(base);
  const otherAmount: Route = { ...pulls, targetPull: { ...pulls.targetPull!, signedAmount: pulls.targetPull!.signedAmount * 2n } };
  return [
    { name: 'materialize', initial: sourceHub(base), tx: materialize(pulls) },
    { name: 'materialize-unknown-order', initial: sourceHub(), tx: materialize(pulls) },
    { name: 'materialize-unknown-order-other-amount', initial: sourceHub(), tx: materialize(otherAmount) },
    { name: 'materialize-newer-order', initial: sourceHub(moreGive), tx: materialize(pulls) },
    { name: 'materialize-twice', initial: sourceHub(resting()), tx: materialize(pulls) },
    { name: 'materialize-retired', initial: sourceHub(retired), tx: materialize(pulls) },
    { name: 'materialize-other-amount', initial: sourceHub(base), tx: materialize(otherAmount) },
    { name: 'materialize-other-pull', initial: sourceHub(base), tx: materialize(otherPull(pulls)) },
    { name: 'materialize-without-pulls', initial: sourceHub(base), tx: materialize({ ...base, status: 'target_prepared' }) },
    { name: 'materialize-not-prepared', initial: sourceHub(base), tx: materialize({ ...pulls, status: 'resting' }) },
    { name: 'materialize-from-the-future', initial: sourceHub(base), tx: materialize({ ...pulls, updatedAt: NOW + 30_001 }) },
    { name: 'materialize-without-account', initial: state(SOURCE_HUB, SOURCE_HUB_SIGNER, OTHER, base), tx: materialize(pulls) },
    { name: 'register-too-far', initial: targetHub(), tx: register(far) },
    { name: 'close-unknown-order', initial: sourceHub(), tx: { type: 'crossPullClose', data: { orderId: resting().orderId, binary: '0x' } } },
    { name: 'prepare-wrong-hash', initial: sourceHub(), tx: prepare({ ...base, routeHash: OTHER }) },
    { name: 'prepare-no-time', initial: sourceHub(), tx: prepare({ ...base, createdAt: 0 }) },
    { name: 'prepare-one-pull', initial: sourceHub(), tx: prepare({ ...base, sourcePull: preparedRoute().sourcePull! }) },
    { name: 'prepare-target-pull-only', initial: sourceHub(), tx: prepare({ ...base, targetPull: pulls.targetPull! }) },
    { name: 'prepare-same-stack', initial: sourceHub(), tx: prepare({ ...base, target: { ...base.target, jurisdiction: base.source.jurisdiction } }) },
    { name: 'prepare-colon-order', initial: sourceHub(), tx: prepare(reissued(base, { orderId: 'a:b' })) },
    { name: 'prepare-at-target-hub', initial: targetHub(), tx: prepare(base) },
    { name: 'prepare-foreign-jurisdiction', initial: sourceHub(), tx: prepare(foreign) },
    { name: 'prepare-foreign-signer', initial: sourceHub(), tx: prepare(foreignSigner) },
    { name: 'prepare-with-pulls', initial: sourceHub(), tx: prepare(preparedRoute()) },
    { name: 'prepare-not-an-intent', initial: sourceHub(), tx: prepare({ ...base, status: 'resting' }) },
    { name: 'prepare-unknown-token', initial: sourceHub(), tx: prepare(unknownToken) },
    { name: 'prepare-retry', initial: sourceHub(base), tx: prepare(base) },
    { name: 'prepare-other-terms', initial: sourceHub(base), tx: prepare(moreGive) },
    { name: 'prepare-after-materialization', initial: sourceHub(resting()), tx: prepare(base) },
    { name: 'prepare-other-terms-after-materialization', initial: sourceHub(resting()), tx: prepare(moreGive) },
    { name: 'prepare-retired-retry', initial: sourceHub(retired), tx: prepare(base) },
    { name: 'prepare-retired-other-terms', initial: sourceHub(retired), tx: prepare(moreGive) },
    { name: 'prepare-without-account', initial: state(SOURCE_HUB, SOURCE_HUB_SIGNER, OTHER), tx: prepare(base) },
    { name: 'prepare-user-with-pulls', initial: state(SOURCE_USER, SOURCE_USER_SIGNER, SOURCE_HUB), tx: prepare(preparedRoute()) },
    { name: 'prepare-user-expired', initial: afterOpening(state(SOURCE_USER, SOURCE_USER_SIGNER, SOURCE_HUB)), tx: prepare(base) },
    { name: 'register-wrong-hash', initial: targetHub(), tx: register({ ...resting(), routeHash: OTHER }) },
    { name: 'register-no-pulls', initial: targetHub(), tx: register({ ...base, status: 'resting' }) },
    { name: 'register-elsewhere', initial: state(OTHER, SOURCE_USER_SIGNER, SOURCE_USER), tx: register(resting()) },
    { name: 'register-foreign-signer', initial: targetHub(), tx: register(resting(signer)) },
    { name: 'register-unknown-token', initial: targetHub(), tx: register(resting(materialized(unknownToken))) },
    { name: 'register-repeat', initial: targetHub(resting()), tx: register(resting()) },
    { name: 'register-other-pull', initial: targetHub(resting()), tx: register(otherPull(resting())) },
    { name: 'admit-live-account', initial: sourceHub(resting()), tx: admit() },
    { name: 'admit-frozen-account', initial: frozen(sourceHub(resting()), SOURCE_USER), tx: admit() },
    // The gate knows the user by the source id only, so another id on the target chain is booked.
    { name: 'admit-frozen-target-account', initial: frozen(targetHub(remote), TARGET_USER), tx: admit() },
    { name: 'admit-unknown-order', initial: targetHub(), tx: admit() },
    { name: 'admit-expired', initial: afterOpening(sourceHub(resting())), tx: admit() },
    { name: 'admit-after-fill', initial: targetHub(filled), tx: admit() },
    { name: 'admit-after-clear-request', initial: targetHub({ ...remote, status: 'clear_requested', updatedAt: NOW + 5 }), tx: admit() },
    { name: 'admit-after-cancel', initial: targetHub({ ...remote, status: 'cancelled', updatedAt: NOW + 5 }), tx: admit() },
    { name: 'remove-remote-order', initial: targetHub(remote), tx: remove() },
    { name: 'remove-after-fill', initial: targetHub(filled), tx: remove() },
    { name: 'remove-twice', initial: targetHub({ ...remote, status: 'clear_requested' }), tx: remove() },
    { name: 'remove-after-close', initial: targetHub({ ...remote, status: 'cancelled' }), tx: remove() },
    { name: 'remove-unknown-order', initial: targetHub(), tx: remove() },
    { name: 'notice-removed', initial: sourceHub(remote), tx: notice() },
    { name: 'notice-removed-after-clear-request', initial: sourceHub({ ...remote, status: 'clear_requested' }), tx: notice() },
    { name: 'notice-removed-after-close', initial: sourceHub({ ...remote, status: 'cancelled' }), tx: notice() },
    { name: 'notice-unknown-order', initial: sourceHub(), tx: notice() },
    { name: 'notice-before-the-pulls', initial: sourceHub({ ...remote, status: 'target_prepared' }), tx: notice() },
    { name: 'notice-repeat', initial: sourceHub(remote), tx: notice({ cancelRemainder: false }) },
    { name: 'notice-same-step-other-amounts', initial: sourceHub(remote), tx: notice({ cumulativeExecutionSourceAmount: 1n }) },
    { name: 'notice-over-the-order', initial: sourceHub(remote), tx: notice({
      fillSeq: 1, cumulativeExecutionSourceAmount: remote.source.amount + 1n, cumulativeExecutionTargetAmount: remote.target.amount,
    }) },
    { name: 'notice-whole-order', initial: sourceHub(remote), tx: notice({
      fillSeq: 1, cumulativeExecutionSourceAmount: remote.source.amount, cumulativeExecutionTargetAmount: remote.target.amount,
      cancelRemainder: false,
    }) },
    { name: 'clear-unknown-order', initial: sourceHub(), tx: clear('unknown') },
    { name: 'clear-no-order', initial: sourceHub(), tx: clear('') },
    { name: 'clear-unopened-intent', initial: sourceHub(base), tx: clear(base.orderId) },
    { name: 'clear-after-cancel', initial: sourceHub({ ...resting(), status: 'cancelled' }), tx: clear(base.orderId) },
    ...malformed(),
    capCase('cap-stable-at-limit', 1, 6_500_000n * 10n ** 6n),
    capCase('cap-stable-over-limit', 1, 6_500_000n * 10n ** 6n + 1n),
    capCase('cap-volatile-without-price', 2, 10n ** 24n),
    capCase('cap-volatile-at-limit', 2, 2_600n * 10n ** 18n, 25_000_000n),
    capCase('cap-volatile-over-limit', 2, 2_600n * 10n ** 18n + 10n ** 12n, 25_000_000n),
  ];
};

const project = (value: EntityState) => ({
  entityId: value.entityId,
  timestamp: value.timestamp,
  knownAccounts: [...value.accounts.keys()],
  frozenAccounts: [...value.accounts].filter(([, account]) => account.status !== 'active').map(([id]) => id),
  crossJurisdictionSwaps: collection(value.crossJurisdictionSwaps),
  crossJurisdictionAuthorizations: collection(value.crossJurisdictionAuthorizations),
});

const roots = (value: EntityState) => {
  const { crossJurisdictionSwaps, crossJurisdictionAuthorizations } = project(value);
  return [crossJurisdictionSwaps, crossJurisdictionAuthorizations].map(row => row.root);
};

const admits = (tx: EntityTx): boolean => {
  try {
    validateEntityTx(tx, 'CROSS_J_REFUSAL');
    return true;
  } catch {
    return false;
  }
};

/** Opening commands a Hub must answer without stopping: a status line, a typed reject, or nothing. */
export const executeCrossJRefusals = async () => Promise.all(cases().map(async ({ name, initial, tx, usdAsk }) => {
  const row = {
    name,
    signerId: initial.config.validators[0],
    authorityJurisdiction: initial.config.jurisdiction,
    usdAsk: usdAsk ?? null,
    before: project(initial),
    tx,
    admitted: admits(tx),
  };
  if (!row.admitted) return { ...row, rejected: true, events: [], rootsAfter: roots(initial), outputs: 0, booked: 0 };
  const prior = readEntityFrameEvents(initial).length;
  const result = await applyEntityTx(env, initial, tx, { storageChanges: [], candidateEffects: [] });
  const offers = (result.swapOffersCreated ?? []).map(offer => normalizeSwapOfferForOrderbook(offer, offer.fromEntity));
  return {
    ...row,
    rejected: result.skippedError !== undefined,
    events: readEntityFrameEvents(result.newState).slice(prior),
    rootsAfter: roots(result.newState),
    outputs: result.outputs.length,
    booked: offers.filter(offer => admitOrderbookOfferForMatching(result.newState, offer)).length,
  };
}));
