import { expect, test } from 'bun:test';
import { applyEntityTx } from '../../../entity/tx/apply';
import { createEmptyEnv } from '../../../runtime';
import { applyCrossJurisdictionFillProgress, deriveCanonicalCrossJurisdictionMarket, buildPreparedCrossJurisdictionRoute, buildCrossJurisdictionPullBinding, cloneCrossJurisdictionRoute, deriveCrossJurisdictionPrivateSeed, buildCrossJurisdictionPullReveal, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { getPullLockAdmissionError } from '../../../account/tx/handlers/settlement/pull';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { deriveDelta } from '../../../account/utils';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { applySourceHubCrossJurisdictionFillProgress } from '../../../entity/tx/handlers/account-cross-j-followups';
import { flushDeferredHashLadderReveals, queueHashLadderRevealRegistration, queueSourceHubClaimRegistrationsForAccount } from '../../../entity/tx/j-events-htlc';
import { processOrderbookCancels } from '../../../entity/tx/handlers/account/index';
import { crossJurisdictionBookAdmissionKeyFor, crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/orderbook';
import { handleCrossJurisdictionSalvageEntityTx } from '../../../entity/tx/handlers/cross-j/salvage';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { buildAccountProofBody } from '../../../protocol/dispute/proof-builder';
import type { AccountTx } from '../../../types/account';
import { addReplica, addr, entity, makeJurisdiction, jref, makeState, installJurisdictions, getTestAccountForWrite, putTestAccountDelta, putTestAccountPull, putTestAccountSwapOffer } from '../../helpers/cross-j';
import { selectCrossJOpeningAccountProposalTxs } from '../../../entity/transition/cross-j-proposer-materialization';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';
import { hasProposableAccount } from '../../../entity/consensus/account/work-index';
import { getStaticSwapTokenDimensions } from '../../../books/swap/types';
import { validateCrossJurisdictionSourceBinding } from '../../../account/tx/handlers/swap/offer/cross-j-binding';
import { LIMITS } from '../../../config/constants';
import type { EntityState } from '../../../entity/types';
import { handleOrderbookSweepCrossJurisdictionEntityTx } from '../../../entity/tx/handlers/cross-j/sweep';
import { validateEntityTx } from '../../../entity/tx-validation';
import { clearEntityFrameEvents, readEntityFrameEvents } from '../../../entity/frame-events';
import { createEmptyBatch, initJBatch } from '../../../jurisdiction/machine/batch';
import { computeEntityConsensusSectionDigestsCold } from '../../../entity/consensus/state-root';
import { safeStringify } from '../../../protocol/serialization';
import { haltRuntimeFailure, rejectFailure } from '../../../protocol/errors/failure-taxonomy';

const sourceJ = makeJurisdiction('source', 1, '11', '12');
const targetJ = makeJurisdiction('target', 2, '21', '22');
const intent = (): CrossJurisdictionSwapRoute => ({
  orderId: 'review-route', makerEntityId: entity('01'), hubEntityId: entity('02'),
  sourceSignerId: addr('31'), sourceHubSignerId: addr('32'), targetHubSignerId: addr('33'), targetSignerId: addr('34'),
  source: { jurisdiction: jref(sourceJ), entityId: entity('01'), counterpartyEntityId: entity('02'), tokenId: 1, amount: 1000n },
  target: { jurisdiction: jref(targetJ), entityId: entity('03'), counterpartyEntityId: entity('04'), tokenId: 1, amount: 900n },
  sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  status: 'intent', createdAt: 1000, updatedAt: 1000, expiresAt: 61000,
});
const prepared = () => buildPreparedCrossJurisdictionRoute(intent(), { runtimeSeed: 'review-seed', now: 1000 });
const resting = (): CrossJurisdictionSwapRoute => ({ ...prepared(), status: 'resting' });
const context = (role: 'sourceHub' | 'targetHub' | 'sourceUser' | 'targetUser') => {
  const source = role.startsWith('source');
  const hub = role.endsWith('Hub');
  const self = source ? (hub ? '02' : '01') : (hub ? '03' : '04');
  const peer = source ? (hub ? '01' : '02') : (hub ? '04' : '03');
  const signer = source ? (hub ? '32' : '31') : (hub ? '33' : '34');
  const state = makeState(entity(self), addr(signer), source ? sourceJ : targetJ, entity(peer));
  const env = createEmptyEnv('review');
  env.state.timestamp = 1000;
  installJurisdictions(env, sourceJ, targetJ);
  return { state, env };
};
const targetLock = (route: CrossJurisdictionSwapRoute): Extract<AccountTx, { type: 'cross_pull_lock' }> => ({
  type: 'cross_pull_lock', data: { pullId: route.targetPull!.pullId, tokenId: route.targetPull!.tokenId,
    amount: route.targetPull!.signedAmount, fullHash: route.targetPull!.fullHash, partialRoot: route.targetPull!.partialRoot,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'target'), crossJurisdictionRoute: route },
});

test('review 2: target Account rejects a source hub substituting the target ladder', () => {
  const route = resting();
  route.targetPull = { ...route.targetPull!, fullHash: `0x${'ab'.repeat(32)}` };
  const { state } = context('targetHub');
  expect(getPullLockAdmissionError(state.accounts.get(entity('04'))!.state, targetLock(route))).not.toBeNull();
});

test('review 2: target Account rejects a non-derived pull ID', () => {
  const route = resting();
  route.targetPull = { ...route.targetPull!, pullId: 'substituted-id' };
  const { state } = context('targetHub');
  expect(getPullLockAdmissionError(state.accounts.get(entity('04'))!.state, targetLock(route))).not.toBeNull();
});

test('review 2: target hub refuses registration of different ladders', async () => {
  const { state, env } = context('targetHub');
  const route = resting();
  route.targetPull = { ...route.targetPull!, partialRoot: `0x${'ab'.repeat(32)}` };
  const result = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route } });
  expect(result.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
  expect(result.accountTxs ?? []).toEqual([]);
  expect(result.skippedError).toBeUndefined();
  expect(result.outputs).toEqual([]);
  expect(readEntityFrameEvents(result.newState)).toEqual([{ type: 'status', message: `❌ Cross-j register ${route.orderId} rejected before Account queue: Cross-j pull ladders do not match` }]);
});

test('an opening counts queued openings, and one that lost its capacity holds back no other work', async () => {
  const { state, env } = context('sourceHub');
  const target = context('targetHub').state;
  addReplica(env, state, addr('32'));
  addReplica(env, target, addr('33'));
  const consensus = createAccountConsensusContext(env);
  const funded = state.accounts.get(entity('01'))!.state.deltas.get(1)!;
  const amount = deriveDelta(funded, true).outCapacity;
  const register = async (hub: typeof state, peer: string, orderId: string) => {
    const { source, target: payout, ...rest } = intent();
    const route = buildPreparedCrossJurisdictionRoute({
      ...rest, orderId, source: { ...source, amount }, target: { ...payout, amount },
    }, { runtimeSeed: 'review-seed', now: 1000 });
    const result = await applyEntityTx(env, hub, {
      type: 'registerCrossJurisdictionSwap', data: { route: { ...route, status: 'resting' } },
    });
    const txs = (result.accountTxs ?? []).map(({ tx }) => tx);
    if (txs.length > 0) await applyAccountInput(consensus, getTestAccountForWrite(hub, peer), { kind: 'enqueue', txs });
    return { txs: txs.map(tx => tx.type), events: readEntityFrameEvents(result.newState) };
  };
  expect((await register(state, entity('01'), 'first')).txs).toEqual(['cross_pull_lock', 'swap_offer']);
  expect((await register(target, entity('04'), 'first')).txs).toEqual(['cross_pull_lock']);
  const second = await register(state, entity('01'), 'second');
  expect(second.txs).toEqual([]);
  expect(second.events.at(-1)).toEqual({ type: 'status',
    message: `❌ Cross-j register second rejected before Account queue: Insufficient pull capacity: need ${amount}, available 0` });

  // The user revokes the capacity after admission, while both Hub Accounts hold unrelated work.
  const work: AccountTx = { type: 'set_credit_limit', data: { tokenId: 1, amount: 5n } };
  for (const [hub, peer] of [[state, '01'], [target, '04']] as const) {
    await applyAccountInput(consensus, getTestAccountForWrite(hub, entity(peer)), { kind: 'enqueue', txs: [work] });
  }
  const account = getTestAccountForWrite(state, entity('01'));
  const opening = account.mempool.slice(0, 2);
  expect(selectCrossJOpeningAccountProposalTxs(env, state, account)).toEqual(opening);
  putTestAccountDelta(account, { ...funded, leftCreditLimit: 0n });
  expect(selectCrossJOpeningAccountProposalTxs(env, state, account)).toEqual([work]);
  expect(selectCrossJOpeningAccountProposalTxs(env, target, target.accounts.get(entity('04'))!)).toEqual([work]);
  await proposeAccountFrame(consensus, account, 1000, 0);
  expect(account.pendingFrame?.accountTxs).toEqual([work]);
  expect(account.mempool).toEqual(opening);
});

test('a waiting opening beside a full lock table is not work, and no leg goes while its sibling has a chain event to apply', async () => {
  const { state, env } = context('sourceHub');
  const target = context('targetHub').state;
  addReplica(env, state, addr('32'));
  addReplica(env, target, addr('33'));
  const consensus = createAccountConsensusContext(env);
  const register = async (hub: EntityState, peer: string): Promise<void> => {
    const result = await applyEntityTx(env, hub, { type: 'registerCrossJurisdictionSwap', data: { route: resting() } });
    const txs = (result.accountTxs ?? []).map(({ tx }) => tx);
    await applyAccountInput(consensus, getTestAccountForWrite(hub, entity(peer)), { kind: 'enqueue', txs });
  };
  await register(state, '01');
  const source = getTestAccountForWrite(state, entity('01'));
  const opening = [...source.mempool];

  // The sibling leg is missing, and the payment waits for a lock to resolve: neither can go.
  const locks = source.state.locks;
  source.state.locks = new Map(Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS }, (_, index) => [`lock-${index}`, {}])) as unknown as typeof locks;
  source.mempool.push({ type: 'htlc_lock', data: {} } as unknown as AccountTx);
  expect(accountHasProposableMempool(source)).toBe(true);
  expect(hasProposableAccount(env, state)).toBe(false);
  source.state.locks = locks;
  expect(hasProposableAccount(env, state)).toBe(true);
  source.mempool.pop();

  await register(target, '04');
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toEqual(opening);
  const sibling = [...env.state.eReplicas.values()].find(replica => replica.entityId === target.entityId)!;
  const height = target.lastFinalizedJHeight + 1;
  sibling.jHistory = { scannedThroughHeight: height, eventBlocks: new Map([[height, {}]]) } as unknown as NonNullable<typeof sibling.jHistory>;
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toBeNull();
  sibling.state.lastFinalizedJHeight = height;
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toEqual(opening);

  // The sibling Hub is paying its whole capacity away in a frame that its user has not acknowledged, or it disputes that user.
  const payout = getTestAccountForWrite(target, entity('04'));
  const payment: AccountTx = { type: 'direct_payment', data: {
    tokenId: 1, amount: deriveDelta(payout.state.deltas.get(1)!, true).outCapacity, route: [target.entityId, entity('04')],
    fromEntityId: target.entityId, toEntityId: entity('04'), deliveryMode: 'direct',
  } };
  payout.pendingFrame = { accountTxs: [payment] } as unknown as NonNullable<typeof payout.pendingFrame>;
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toBeNull();
  delete payout.pendingFrame;
  payout.status = 'disputed';
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toBeNull();
});

test('an opening waits behind a signed settlement, and the settlement submission never waits behind the opening', async () => {
  const { state, env } = context('sourceHub');
  const target = context('targetHub').state;
  addReplica(env, state, addr('32'));
  addReplica(env, target, addr('33'));
  const consensus = createAccountConsensusContext(env);
  for (const [hub, peer] of [[state, '01'], [target, '04']] as const) {
    const result = await applyEntityTx(env, hub, { type: 'registerCrossJurisdictionSwap', data: { route: resting() } });
    const txs = (result.accountTxs ?? []).map(({ tx }) => tx);
    await applyAccountInput(consensus, getTestAccountForWrite(hub, entity(peer)), { kind: 'enqueue', txs });
  }
  const source = getTestAccountForWrite(state, entity('01'));
  const payout = getTestAccountForWrite(target, entity('04'));
  const [opening, payoutOpening] = [[...source.mempool], [...payout.mempool]];
  expect(payoutOpening.map(tx => tx.type)).toEqual(['cross_pull_lock']);

  // Both sides signed the Hub's collateral withdrawal while its J batch was busy: the lock was queued in between.
  const workspace = { revision: 1, status: 'ready_to_submit', ops: [], executorIsLeft: true, settlementHash: `0x${'5e'.repeat(32)}` };
  payout.state.settlementWorkspace = workspace as unknown as NonNullable<typeof payout.state.settlementWorkspace>;
  expect(selectCrossJOpeningAccountProposalTxs(env, state, source)).toBeNull();
  expect(selectCrossJOpeningAccountProposalTxs(env, target, payout)).toBeNull();
  const submit: AccountTx = { type: 'settle_transition', data: { kind: 'submit', revision: 1, workspaceHash: `0x${'5f'.repeat(32)}` } };
  payout.mempool.push(submit);
  expect(accountHasProposableMempool(payout)).toBe(true);
  expect(selectCrossJOpeningAccountProposalTxs(env, target, payout)).toEqual([submit]);

  // The same holds when the source leg was already proposed before the freeze.
  await proposeAccountFrame(consensus, source, 1000, 0, opening);
  expect(source.pendingFrame?.accountTxs).toEqual(opening);
  expect(selectCrossJOpeningAccountProposalTxs(env, target, payout)).toEqual([submit]);

  payout.mempool.pop();
  delete payout.state.settlementWorkspace;
  expect(selectCrossJOpeningAccountProposalTxs(env, target, payout)).toEqual(payoutOpening);
});

for (const role of ['sourceHub', 'targetHub', 'sourceUser', 'targetUser'] as const) {
  test(`review 2 reamend: ${role} rejects a resting opening missing its target pull`, async () => {
    const { state, env } = context(role);
    const route = resting();
    delete route.targetPull;
    const before = computeEntityConsensusSectionDigestsCold(state);
    const result = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route } });
    expect(result.skippedError).toContain(`CROSS_J_REGISTER_OPENING_PULLS_MISSING:${route.orderId}`);
    expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
    expect(result.outputs).toEqual([]);
    expect(result.accountTxs ?? []).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([]);
  });
}

for (const role of ['sourceUser', 'targetUser'] as const) {
  test(`review 2 reamend: ${role} stores mismatched ladders without hub admission`, async () => {
    const { state, env } = context(role);
    const route = resting();
    route.targetPull = { ...route.targetPull!, partialRoot: `0x${'ab'.repeat(32)}` };
    const result = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route } });
    expect(result.skippedError).toBeUndefined();
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
    expect(result.outputs).toEqual([]);
    expect(result.accountTxs ?? []).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([{ type: 'status', message: `🌉 Cross-j swap ${route.orderId} registered` }]);
  });
}

test('review 3: confirmed equal target ratio cannot republish a timestamp refresh', async () => {
  const { state } = context('targetUser');
  const route = { ...resting(), targetRegistryRecord: { fillRatio: 65535, revealedAt: 1 } };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
  const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 65535 } });
  expect(result.jOutputs ?? []).toEqual([]);
  expect(result.hashesToSign ?? []).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
  expect(() => queueHashLadderRevealRegistration(state, entity('03'), route.targetPull!, { fillRatio: 65535 }, true)).toThrow('TARGET_REVEAL_REQUIRES_STANDALONE_PUBLICATION');
});

test('review 4: late registration cannot resurrect a terminal route', async () => {
  const { state, env } = context('targetHub');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, { ...route, status: 'cancelled' });
  const result = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route } });
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)!.status).toBe('cancelled');
  expect(result.accountTxs ?? []).toEqual([]);
});

test('review 5: expired raw intent never becomes durable hub work', async () => {
  const { state, env } = context('sourceHub');
  const route = { ...intent(), expiresAt: 1000 };
  const result = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } });
  expect(result.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
  expect(result.outputs).toEqual([]);
});

test('an order that no Account accepts is refused before the hub stores it', async () => {
  const { source, target, ...rest } = intent();
  // Token 2 has 18 decimals, so one base unit is far below its lot.
  const refused: CrossJurisdictionSwapRoute[] = [
    { ...rest, source, target, orderId: 'a/b' },
    { ...rest, source, target, makerEntityId: entity('02') },
    { ...rest, source: { ...source, tokenId: 2, amount: 1n }, target },
    { ...rest, source: { ...source, tokenId: 2, amount: 10n ** 12n + 1n }, target },
  ];
  for (const route of refused) {
    const { state, env } = context('sourceHub');
    const result = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } });
    expect(result.skippedError).toContain('CROSS_J_RAW_PREPARE_OFFER_INVALID');
    expect(result.newState.crossJurisdictionSwaps?.size ?? 0).toBe(0);
    expect(result.outputs).toEqual([]);
  }
});

test('an opening waits while its Account has no free pull or offer place', async () => {
  const { state, env } = context('sourceHub');
  const target = context('targetHub').state;
  addReplica(env, state, addr('32'));
  addReplica(env, target, addr('33'));
  const consensus = createAccountConsensusContext(env);
  for (const [hub, peer] of [[state, '01'], [target, '04']] as const) {
    const result = await applyEntityTx(env, hub, { type: 'registerCrossJurisdictionSwap', data: { route: resting() } });
    await applyAccountInput(consensus, getTestAccountForWrite(hub, entity(peer)), {
      kind: 'enqueue', txs: (result.accountTxs ?? []).map(({ tx }) => tx),
    });
  }
  const source = getTestAccountForWrite(state, entity('01'));
  const sibling = getTestAccountForWrite(target, entity('04'));
  const opening = [...source.mempool];
  const selected = () => selectCrossJOpeningAccountProposalTxs(env, state, source);
  expect(selected()).toEqual(opening);

  const pull = { crossJurisdiction: {} };
  for (const account of [source, sibling]) {
    const pulls = account.state.pulls;
    const full = Array.from({ length: LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS }, (_, index) => [`pull-${index}`, pull]);
    account.state.pulls = new Map(full as never) as unknown as typeof pulls;
    expect(selected()).toBeNull();
    account.state.pulls = pulls;
    expect(selected()).toEqual(opening);
  }

  const offers = source.state.swapOffers;
  source.state.swapOffers = new Map([['review-route', {}]]) as unknown as typeof offers;
  expect(selected()).toBeNull();
  source.state.swapOffers = offers;
  expect(selected()).toEqual(opening);
});

test('a cancel beside a late opening waits for the sweep, and one for a same-chain offer with its id does not', () => {
  const { state } = context('sourceHub');
  const route = resting();
  const accountId = entity('01');
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  state.orderbookExt = { books: new Map(), orderPairs: new Map() } as never;
  const cancelled = (crossJurisdiction?: CrossJurisdictionSwapRoute) => {
    getTestAccountForWrite(state, accountId).state.swapOffers =
      new Map([[route.orderId, { offerId: route.orderId, crossJurisdiction }]]) as never;
    const { accountTxs, crossJurisdictionFills } = processOrderbookCancels(state, [{ accountId, offerId: route.orderId }]);
    return { resolves: accountTxs.map(({ tx }) => tx.type), fills: crossJurisdictionFills.length };
  };
  expect(cancelled(route)).toEqual({ resolves: [], fills: 0 });
  expect(cancelled()).toEqual({ resolves: ['swap_resolve'], fills: 0 });
  state.crossJurisdictionBookAdmissions =
    new Map([[crossJurisdictionBookAdmissionKeyFor(accountId, route.orderId), { route }]]) as never;
  expect(cancelled(route)).toEqual({ resolves: [], fills: 1 });
});

test('review 5: route clock differing from the source Account is not stored', async () => {
  const { state, env } = context('sourceHub');
  const route = intent();
  route.sourceDisputeConfig = { leftResponseSeconds: 11, rightResponseSeconds: 10 };
  const result = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } });
  expect(result.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
  expect(result.outputs).toEqual([]);
});

test('review 6: uppercase pull hashes reject instead of diverging in storage', () => {
  const route = resting();
  for (const pull of [route.sourcePull!, route.targetPull!]) pull.fullHash = `0x${pull.fullHash.slice(2).toUpperCase()}`;
  const { state } = context('targetHub');
  expect(getPullLockAdmissionError(state.accounts.get(entity('04'))!.state, targetLock(route))).not.toBeNull();
});

test('review 7: salvage publishes independently of a full draft', async () => {
  const { state } = context('targetUser');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  getTestAccountForWrite(state, entity('03')).activeDispute = {
    startedByLeft: false, initialProofbodyHash: `0x${'00'.repeat(32)}`, initialNonce: 1, initialProposerIsLeft: false,
    disputeTimeout: 21, disputeStartTimestamp: 1, jNonce: 1, starterInitialArguments: '0x', starterCounterArguments: '0x',
    starterCounterProofCommitment: `0x${'00'.repeat(32)}`, observedOnChain: true,
  };
  state.jBatchState = initJBatch();
  for (let i = 0; i < 32; i++) {
    state.jBatchState.batch.hashLadderRegistrations.push({ counterpartyEntity: entity('03'), targetRole: true,
      fullHash: `0x${i.toString(16).padStart(64, '0')}`, partialRoot: `0x${'00'.repeat(32)}`,
      witness: { fillRatio: 65535, fullSecret: `0x${'00'.repeat(32)}`, reveals: [`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`] } });
  }
  const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
  const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 65535 } });
  expect(result.outputs).toEqual([]);
  expect(result.jOutputs).toHaveLength(1);
  expect(result.hashesToSign).toHaveLength(1);
  expect(result.newState.jBatchState).toEqual(state.jBatchState);
  expect(readEntityFrameEvents(result.newState)).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)!.pendingTargetRegistryReveal).toBeDefined();
});

test('review 8: same-stack explicit market is a typed prepare reject', async () => {
  const { state, env } = context('sourceHub');
  const route = intent();
  route.target = { ...route.target, jurisdiction: route.source.jurisdiction, tokenId: 2 };
  route.bookOwnerEntityId = entity('02');
  route.venueId = 'explicit-same-stack';
  const result = await applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } });
  expect(result.skippedError).toContain('DISTINCT_STACKS_REQUIRED');
  expect(result.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
});

test('review 9: clear of raw intent is a typed reject', async () => {
  const { state, env } = context('sourceHub');
  const route = withCanonicalCrossJurisdictionRouteHash(intent());
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const result = await applyEntityTx(env, state, { type: 'requestCrossJurisdictionClear', data: { orderId: route.orderId, cancelRemainder: true } });
  expect(result.skippedError).toContain('CROSS_J_CLEAR_INTENT_UNMATERIALIZED');
});

test('review 10: materialization absorbs exact intent cancelled earlier in the frame', async () => {
  const { state, env } = context('sourceHub');
  const route = prepared();
  const prior = cloneCrossJurisdictionRoute(route);
  delete prior.sourcePull; delete prior.targetPull;
  prior.status = 'cancelled'; prior.updatedAt = 1001;
  state.crossJurisdictionSwaps!.set(route.orderId, prior);
  const result = await applyEntityTx(env, state, { type: 'materializeCrossJurisdictionSwap', data: { route, proposerSignerId: addr('32') } });
  expect(result.outputs).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)!.status).toBe('cancelled');
});

test('review 11: equal sequence and ratio with different amounts is a typed reject', () => {
  const { state, env } = context('sourceHub');
  const route = { ...resting(), fillSeq: 1, cumulativeFillRatio: 100, executionSourceAmount: 1n, executionTargetAmount: 1n };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  let caught: unknown;
  try { applySourceHubCrossJurisdictionFillProgress(env, state, { orderId: route.orderId, routeHash: route.routeHash!, fillSeq: 1, cumulativeFillRatio: 100, cumulativeExecutionSourceAmount: 2n, cumulativeExecutionTargetAmount: 1n }, [], [], rejectFailure); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ disposition: 'reject', code: 'CROSS_J_EXECUTION_NOTICE_CONFLICT' });
});

test('review 13: a wrong delivered notice is refused alone, the same fault in our own book halts', () => {
  const { state, env } = context('sourceHub');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const good = { orderId: route.orderId, routeHash: route.routeHash!, fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n };
  for (const [wrong, code] of [
    [{ orderId: 'never-stored' }, 'CROSS_J_FILL_ROUTE_MISSING'],
    [{ routeHash: `0x${'ee'.repeat(32)}` }, 'CROSS_J_FILL_ROUTE_HASH_MISMATCH'],
    [{ cumulativeExecutionSourceAmount: 0n }, 'CROSS_J_FILL_PROGRESS_INVALID'],
    [{ cumulativeExecutionTargetAmount: route.target.amount + 1n }, 'CROSS_J_FILL_PROGRESS_INVALID'],
  ] as const) {
    for (const [refuse, disposition] of [[rejectFailure, 'reject'], [haltRuntimeFailure, 'halt_runtime']] as const) {
      let caught: unknown;
      try { applySourceHubCrossJurisdictionFillProgress(env, state, { ...good, ...wrong }, [], [], refuse); } catch (error) { caught = error; }
      expect(caught).toMatchObject({ disposition, code });
      expect(state.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
    }
  }
  for (const status of ['intent', 'target_prepared'] as const) for (const cancelRemainder of [false, true]) {
    const { state: early } = context('sourceHub');
    early.crossJurisdictionSwaps!.set(route.orderId, { ...route, status });
    let caught: unknown;
    try { applySourceHubCrossJurisdictionFillProgress(env, early, { ...good, cancelRemainder }, [], [], rejectFailure); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ disposition: 'reject', code: 'CROSS_J_FILL_ROUTE_NOT_OPEN' });
  }
});

test('review 12: forged salvage ratio is absorbed without state changes', async () => {
  const { state } = context('targetUser');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
  const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 1 } });
  expect(result.outputs).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
});

for (const sent of [false, true]) {
  for (const full of [false, true]) {
    test(`q50 salvage: active dispute with ${sent ? 'sent batch' : 'no sent batch'} and ${full ? 'full' : 'available'} draft`, async () => {
      const { state } = context('targetUser');
      const route = resting();
      state.crossJurisdictionSwaps!.set(route.orderId, route);
      getTestAccountForWrite(state, entity('03')).activeDispute = {
        startedByLeft: false, initialProofbodyHash: `0x${'00'.repeat(32)}`, initialNonce: 1, initialProposerIsLeft: false,
        disputeTimeout: 21, disputeStartTimestamp: 1, jNonce: 1, starterInitialArguments: '0x', starterCounterArguments: '0x',
        starterCounterProofCommitment: `0x${'00'.repeat(32)}`, observedOnChain: true,
      };
      state.jBatchState = initJBatch();
      const unrelated: ReturnType<typeof createEmptyBatch>['hashLadderRegistrations'][number] = { counterpartyEntity: entity('03'), targetRole: true,
        fullHash: `0x${'00'.repeat(32)}`, partialRoot: `0x${'00'.repeat(32)}`,
        witness: { fillRatio: 65535, fullSecret: `0x${'00'.repeat(32)}`,
          reveals: [`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`] } };
      if (full) for (let i = 0; i < 32; i++) state.jBatchState.batch.hashLadderRegistrations.push({ ...unrelated, fullHash: `0x${i.toString(16).padStart(64, '0')}` });
      if (sent) {
        state.jBatchState.status = 'sent';
        state.jBatchState.sentBatch = { batch: { ...createEmptyBatch(), hashLadderRegistrations: [unrelated] },
          batchHash: `0x${'ab'.repeat(32)}`, encodedBatch: '0x', entityNonce: 1,
          firstSubmittedAt: 1000, lastSubmittedAt: 1000, submitAttempts: 1 };
      }
      const beforeBatch = structuredClone(state.jBatchState);
      const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
      const tx = { type: 'crossJurisdictionSalvage' as const, data: { routeId: route.orderId, binary: binary.toUpperCase(), fillRatio: 65535 } };
      const result = await handleCrossJurisdictionSalvageEntityTx(state, tx);
      expect(result.outputs).toEqual([]);
      expect(readEntityFrameEvents(result.newState)).toEqual([]);
      expect(result.jOutputs).toHaveLength(1);
      expect(result.hashesToSign).toHaveLength(1);
      expect(result.newState.jBatchState).toEqual(beforeBatch);
      const witness = { fillRatio: 65535, fullSecret: binary, reveals: unrelated.witness.reveals };
      expect(result.jOutputs![0]!.jTxs[0]).toMatchObject({ type: 'hashLadderReveal', entityId: state.entityId,
        data: { registration: { counterpartyEntity: entity('03'), targetRole: true,
          fullHash: route.targetPull!.fullHash, partialRoot: route.targetPull!.partialRoot, witness } } });
      expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual({ ...route, pendingTargetRegistryReveal: witness });
      clearEntityFrameEvents(result.newState);
      const retry = await handleCrossJurisdictionSalvageEntityTx(result.newState, tx);
      expect(retry.outputs).toEqual([]);
      expect(retry.jOutputs ?? []).toEqual([]);
      expect(retry.hashesToSign ?? []).toEqual([]);
      expect(readEntityFrameEvents(retry.newState)).toEqual([]);
      expect(retry.newState.jBatchState).toEqual(result.newState.jBatchState);
      expect(retry.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(result.newState.crossJurisdictionSwaps!.get(route.orderId));
    });
  }
}

for (const fillRatio of [0, 65535]) {
  test(`q50 salvage: empty route ID with claim ${fillRatio} preserves status precedence`, async () => {
    const { state } = context('targetUser');
    const before = computeEntityConsensusSectionDigestsCold(state);
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: '', binary: `0x${'00'.repeat(32)}`, fillRatio } });
    expect(result.outputs).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([{ type: 'status', message: fillRatio === 0
      ? '🌉 Cross-j reveal port ignored for : invalid result'
      : '🌉 Cross-j reveal port  skipped: route not owned here' }]);
    expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
  });
}

for (const prefix of ['001g', '0x01', '+001', '  01']) {
  test(`q50 salvage: partial ratio prefix ${safeStringify(prefix)} follows TS parseInt`, async () => {
    const { state } = context('targetUser');
    const route = resting();
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    const reveal = buildCrossJurisdictionPullReveal(route, 1, deriveCrossJurisdictionPrivateSeed('review-seed', route));
    const binary = `0x${prefix}${reveal.binary.slice(6)}`;
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 1 } });
    expect(result.outputs).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([]);
    expect(result.jOutputs).toHaveLength(1);
    expect(result.hashesToSign).toHaveLength(1);
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)!.pendingTargetRegistryReveal).toEqual({ fillRatio: 1, fullSecret: `0x${'00'.repeat(32)}`, reveals: reveal.reveals });
    expect(result.newState.jBatchState).toEqual(state.jBatchState);
  });
}

for (const [binary, detail] of [
  ['abcd', 'HASHLADDER_BINARY_INVALID_HEX'], ['0x0', 'HASHLADDER_BINARY_INVALID_HEX'],
  [`0x${'gg'.repeat(32)}`, 'HASHLADDER_FULL_BINARY_INVALID'],
  ['0xgg', 'HASHLADDER_BINARY_INVALID_LENGTH:1'],
  [`0x0000${'00'.repeat(128)}`, 'HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:0'],
  [`0xffff${'00'.repeat(128)}`, 'HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:65535'],
  [`0xgggg${'00'.repeat(128)}`, 'HASHLADDER_PARTIAL_BINARY_RATIO_INVALID:NaN'],
  [`0x0001${'gg'.repeat(128)}`, 'HASHLADDER_PARTIAL_BINARY_REVEALS_INVALID'],
  [`0x${'00'.repeat(32)}`, 'HASHLADDER_BINARY_VERIFY_FAILED'],
] as const) {
  test(`q50 salvage: exact invalid evidence status ${detail}`, async () => {
    const { state } = context('targetUser');
    const route = resting();
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    const before = computeEntityConsensusSectionDigestsCold(state);
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 65535 } });
    expect(result.outputs).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([{ type: 'status', message: `❌ Cross-j reveal port ${route.orderId} invalid pull binary: ${detail}` }]);
    expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
    expect(result.newState.jBatchState).toEqual(state.jBatchState);
  });
}

test('q48 salvage: uppercase-prefix full evidence publishes before the target dispute', async () => {
  const { state } = context('targetUser');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
  expect(state.accounts.get(route.target.entityId)!.activeDispute).toBeUndefined();
  const before = computeEntityConsensusSectionDigestsCold(state);
  const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary: binary.toUpperCase(), fillRatio: 65535 } });
  expect(result.outputs).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual({
    ...route, pendingTargetRegistryReveal: {
      fillRatio: 65535, fullSecret: binary,
      reveals: Array.from({ length: 4 }, () => `0x${'00'.repeat(32)}`),
    },
  });
  expect(result.newState.jBatchState).toEqual(state.jBatchState);
  expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
  expect(readEntityFrameEvents(result.newState)).toEqual([]);
  expect(result.jOutputs).toHaveLength(1);
  expect(result.hashesToSign).toHaveLength(1);
});

test('q48 salvage: raw uppercase empty prefix is zero fill without state mutation', async () => {
  const { state } = context('targetUser');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  expect(state.accounts.get(route.target.entityId)!.activeDispute).toBeUndefined();
  const before = computeEntityConsensusSectionDigestsCold(state);
  const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary: '0X', fillRatio: 65535 } });
  expect(result.outputs).toEqual([]);
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
  expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
  expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
  expect(readEntityFrameEvents(result.newState)).toEqual([
    { type: 'status', message: `🌉 Cross-j reveal port ignored for ${route.orderId}: zero fill` },
  ]);
});

for (const status of ['resting', 'settled'] as const) {
  for (const missingPull of [false, true]) {
    test(`q46 salvage: empty binary on owned ${status} route with ${missingPull ? 'missing' : 'valid'} target pull`, async () => {
      const { state } = context('targetUser');
      const route = { ...resting(), status };
      if (missingPull) delete route.targetPull;
      state.crossJurisdictionSwaps!.set(route.orderId, route);
      const before = computeEntityConsensusSectionDigestsCold(state);
      const result = handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary: '0x', fillRatio: 1 } });
      if (missingPull) {
        await expect(result).rejects.toThrow('CROSS_J_REVEAL_PORT_TARGET_PULL_MISSING');
      } else {
        const applied = await result;
        expect(applied.outputs).toEqual([]);
        expect(computeEntityConsensusSectionDigestsCold(applied.newState)).toEqual(before);
        expect(applied.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
        expect(readEntityFrameEvents(applied.newState)).toEqual(status === 'settled' ? [] : [
          { type: 'status', message: `🌉 Cross-j reveal port ignored for ${route.orderId}: empty result` },
        ]);
      }
      expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
    });
  }
}

for (const ownership of ['missing collection', 'unknown route', 'non-owner'] as const) {
  test(`q46 salvage: positive claim with ${ownership} returns the ownership status only`, async () => {
    const { state } = context(ownership === 'non-owner' ? 'targetHub' : 'targetUser');
    const route = resting();
    const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
    if (ownership === 'non-owner') {
      delete route.targetPull; // Unowned mirror corruption must not enter owned-route validation.
      state.crossJurisdictionSwaps!.set(route.orderId, route);
    } else if (ownership === 'missing collection') delete state.crossJurisdictionSwaps;
    const before = computeEntityConsensusSectionDigestsCold(state);
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 1 } });
    expect(result.outputs).toEqual([]);
    expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
    expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
    expect(readEntityFrameEvents(result.newState)).toEqual([
      { type: 'status', message: `🌉 Cross-j reveal port ${route.orderId} skipped: route not owned here` },
    ]);
  });
}

test('review 13: private seed whitespace canonicalizes before hashing', () => {
  expect(deriveCrossJurisdictionPrivateSeed(' review-seed\n', intent())).toBe(deriveCrossJurisdictionPrivateSeed('review-seed', intent()));
});

for (const existing of ['confirmed', 'queued', 'pending'] as const) {
  test(`review 3 amend: retry 100 remains a no-op with ${existing} 100 and queued 200`, () => {
    const { state } = context('sourceHub');
    const route = resting();
    const seed = deriveCrossJurisdictionPrivateSeed('review-seed', route);
    const reveal = (ratio: number) => buildCrossJurisdictionPullReveal(route, ratio, seed);
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    if (existing === 'confirmed') route.sourceRegistryRecord = { fillRatio: 100, revealedAt: 1 };
    if (existing === 'pending') route.pendingSourceRegistryReveal = reveal(100);
    state.jBatchState = initJBatch();
    for (const ratio of existing === 'queued' ? [100, 200] : [200]) {
      state.jBatchState.batch.hashLadderRegistrations.push({ counterpartyEntity: entity('01'), targetRole: false,
        fullHash: route.sourcePull!.fullHash, partialRoot: route.sourcePull!.partialRoot,
        witness: { fillRatio: ratio, fullSecret: `0x${'00'.repeat(32)}`, reveals: [`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`] } });
    }
    const before = structuredClone(state.jBatchState);
    expect(queueHashLadderRevealRegistration(state, entity('01'), route.sourcePull!, reveal(100), false)).toBe('already-queued');
    expect(state.jBatchState).toEqual(before);
    expect(() => queueHashLadderRevealRegistration(state, entity('01'), route.sourcePull!, reveal(150), false)).toThrow('REGISTRATION_CONFLICT');
  });
}

test('review 3 amend: pending 200 prevents a new stale ratio 150', () => {
  const { state } = context('sourceHub');
  const route = resting();
  const seed = deriveCrossJurisdictionPrivateSeed('review-seed', route);
  route.pendingSourceRegistryReveal = buildCrossJurisdictionPullReveal(route, 200, seed);
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  expect(() => queueHashLadderRevealRegistration(state, entity('01'), route.sourcePull!, buildCrossJurisdictionPullReveal(route, 150, seed), false)).toThrow('REGISTRATION_CONFLICT');
});

for (const fillRatio of [-1, -0.25, -1e-7, 0, 0.75, 65536, 65536.75, 1e21]) {
  test(`review 12 amend: valid salvage binary with claimed ${fillRatio} is a status without route mutation`, async () => {
    const { state } = context('targetUser');
    const route = resting();
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio } });
    expect(result.outputs).toEqual([]);
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
    expect(readEntityFrameEvents(result.newState)).toEqual([{ type: 'status', message: Math.floor(fillRatio) <= 0
      ? `🌉 Cross-j reveal port ignored for ${route.orderId}: invalid result`
      : `❌ Cross-j reveal port ${route.orderId} fill mismatch: claimed ${Math.floor(fillRatio)}, verified 65535` }]);
  });
}

for (const status of ['resting', 'settled'] as const) {
  test(`review 12 amend: owned ${status} missing target pull remains fatal with an oversized claim`, async () => {
    const { state } = context('targetUser');
    const route = resting();
    const binary = buildCrossJurisdictionPullReveal(route, 65535, deriveCrossJurisdictionPrivateSeed('review-seed', route)).binary;
    delete route.targetPull;
    route.status = status;
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    const before = computeEntityConsensusSectionDigestsCold(state);
    await expect(handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary, fillRatio: 65536 } })).rejects.toThrow('CROSS_J_REVEAL_PORT_TARGET_PULL_MISSING');
    expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
  });
}

for (const freeSlot of [false, true]) {
  test(`review 3 reamend: salvage retry preserves a deferred witness with ${freeSlot ? 'available' : 'full'} capacity`, async () => {
    const { state } = context('targetUser');
    const route = resting();
    const reveal = buildCrossJurisdictionPullReveal(route, 100, deriveCrossJurisdictionPrivateSeed('review-seed', route));
    const pending = { fillRatio: 100, fullSecret: `0x${'00'.repeat(32)}`, reveals: reveal.reveals! };
    route.pendingTargetRegistryReveal = pending;
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    getTestAccountForWrite(state, entity('03')).activeDispute = {
      startedByLeft: false, initialProofbodyHash: `0x${'00'.repeat(32)}`, initialNonce: 1, initialProposerIsLeft: false,
      disputeTimeout: 21, disputeStartTimestamp: 1, jNonce: 1, starterInitialArguments: '0x', starterCounterArguments: '0x',
      starterCounterProofCommitment: `0x${'00'.repeat(32)}`, observedOnChain: true,
    };
    state.jBatchState = initJBatch();
    for (let i = 0; i < 32; i++) {
      state.jBatchState.batch.hashLadderRegistrations.push({ counterpartyEntity: entity('03'), targetRole: true,
        fullHash: `0x${i.toString(16).padStart(64, '0')}`, partialRoot: `0x${'00'.repeat(32)}`,
        witness: { fillRatio: 65535, fullSecret: `0x${'00'.repeat(32)}`, reveals: [`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`] } });
    }
    expect(flushDeferredHashLadderReveals(state, entity('03'))).toBe(0);
    expect(state.crossJurisdictionSwaps!.get(route.orderId)!.pendingTargetRegistryReveal).toEqual(pending);
    if (freeSlot) state.jBatchState.batch.hashLadderRegistrations.pop();
    const before = computeEntityConsensusSectionDigestsCold(state);
    const beforeBatch = structuredClone(state.jBatchState);
    const result = await handleCrossJurisdictionSalvageEntityTx(state, { type: 'crossJurisdictionSalvage', data: { routeId: route.orderId, binary: reveal.binary, fillRatio: 100 } });
    expect(computeEntityConsensusSectionDigestsCold(result.newState)).toEqual(before);
    expect(result.newState.jBatchState).toEqual(beforeBatch);
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual({ ...route, pendingTargetRegistryReveal: pending });
    expect(result.outputs).toEqual([]);
    expect(readEntityFrameEvents(result.newState)).toEqual([]);
    if (!freeSlot) result.newState.jBatchState!.batch.hashLadderRegistrations.pop();
    expect(flushDeferredHashLadderReveals(result.newState, entity('03'))).toBe(0);
    expect(result.newState.jBatchState!.batch.hashLadderRegistrations).toEqual(beforeBatch.batch.hashLadderRegistrations.slice(0, 31));
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)!.pendingTargetRegistryReveal).toEqual(pending);
    expect(result.jOutputs ?? []).toEqual([]);
    expect(result.hashesToSign ?? []).toEqual([]);
  });
}

for (const missing of [false, true]) {
  test(`review 5 amend: source user ${missing ? 'missing Account' : 'clock mismatch'} remains fatal`, async () => {
    const { state, env } = context('sourceUser');
    const route = intent();
    if (missing) state.accounts.delete(entity('02'));
    else route.sourceDisputeConfig = { leftResponseSeconds: 11, rightResponseSeconds: 10 };
    await expect(applyEntityTx(env, state, { type: 'prepareCrossJurisdictionSwap', data: { route } })).rejects.toThrow(missing ? 'CROSS_J_PREPARED_SOURCE_ACCOUNT_MISSING' : 'CROSS_J_PREPARED_SOURCE_ACCOUNT_CLOCK_MISMATCH');
    expect(state.crossJurisdictionAuthorizations?.has(route.orderId) ?? false).toBe(false);
  });
}

test('review 13 amend: exact ECMAScript trim set determines ladder commitments', () => {
  const plain = deriveCrossJurisdictionPrivateSeed('review-seed', intent());
  const trim = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
    0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
  for (const codepoint of trim) {
    const char = String.fromCodePoint(codepoint);
    expect(deriveCrossJurisdictionPrivateSeed(`${char}review-seed${char}`, intent())).toBe(plain);
    expect(() => deriveCrossJurisdictionPrivateSeed(char, intent())).toThrow('CRYPTO_DETERMINISM_VIOLATION');
  }
  for (const codepoint of [0x85, 0x180e, 0x200b]) {
    const char = String.fromCodePoint(codepoint);
    expect(deriveCrossJurisdictionPrivateSeed(`${char}review-seed${char}`, intent())).not.toBe(plain);
    expect(deriveCrossJurisdictionPrivateSeed(char, intent())).toMatch(/^0x[0-9a-f]{64}$/);
  }
});

/** The close of a buyer pays the exact quote it spent, so a step that spends more than its ratio claims is never stored. */
test('a fill step above the limit price is refused', () => {
  const seller = intent();
  const flipped = { ...seller, source: { ...seller.source, jurisdiction: seller.target.jurisdiction }, target: { ...seller.target, jurisdiction: seller.source.jurisdiction } };
  const buyer = [seller, flipped].find(route => !deriveCanonicalCrossJurisdictionMarket(route).sourceIsBase)!;
  const route: CrossJurisdictionSwapRoute = { ...buyer, status: 'resting',
    source: { ...buyer.source, amount: 65_535_000n }, target: { ...buyer.target, amount: 65_535_000n } };
  const step = (source: bigint) => applyCrossJurisdictionFillProgress(route, {
    fillSeq: 2, cumulativeExecutionSourceAmount: source, cumulativeExecutionTargetAmount: 32_000_000n }, 2_000);
  expect(step(40_000_000n)).toBeUndefined();
  expect(step(32_000_000n)).toMatchObject({ cumulativeFillRatio: 32_000, executionSourceAmount: 32_000_000n });
  // The ratio rounds up, so a trade exactly at the limit price is always within its claim.
  const small: CrossJurisdictionSwapRoute = { ...route, source: { ...route.source, amount: 10_000n }, target: { ...route.target, amount: 10_000n } };
  for (let amount = 1n; amount <= 10_000n; amount += 1n) {
    expect(applyCrossJurisdictionFillProgress(small, { fillSeq: 1, cumulativeExecutionSourceAmount: amount, cumulativeExecutionTargetAmount: amount }, 2_000)).toBeDefined();
  }
});

/** The route hash does not cover traded amounts, so a book never takes them from the order's Hub. */
test('a book admits only an untraded order', async () => {
  const route = resting();
  const owner = crossJurisdictionBookOwnerRef(route);
  const { state, env } = context(owner === entity('02') ? 'sourceHub' : 'targetHub');
  for (const progress of [
    { status: 'partially_filled' }, { fillSeq: 1 }, { executionSourceAmount: route.source.amount + 1n },
  ] as const) {
    const refused = await applyEntityTx(env, state, { type: 'admitCrossJurisdictionBookOrder', data: { route: { ...route, ...progress } } });
    expect(refused.skippedError).toContain('CROSS_J_BOOK_ADMIT_ROUTE_INVALID');
    expect(refused.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
  }
});

test('a repeated registration cannot teach the book trades it never made', async () => {
  const { state, env } = context('targetHub');
  const route = resting();
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  for (const progress of [
    { status: 'partially_filled', fillSeq: 1, cumulativeFillRatio: 32_768, executionSourceAmount: 500n, executionTargetAmount: 450n },
    { status: 'clear_requested' },
  ] as const) {
    const refused = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route: { ...route, ...progress } } });
    expect(refused.skippedError).toContain('CROSS_J_REGISTER_ROUTE_NOT_OPENING');
    expect(refused.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
  }
});

/** The route hash does not cover the Pulls. */
test('a repeated opening message never rewrites what an Entity holds', async () => {
  const route = resting();
  const otherPull = { ...route, targetPull: { ...route.targetPull!, pullId: `0x${'ee'.repeat(32)}` } };
  const registered = context('targetHub');
  registered.state.crossJurisdictionSwaps!.set(route.orderId, route);
  for (const [repeat, refusal] of [[route, undefined], [otherPull, 'CROSS_J_REGISTER_OPENING_CONFLICT']] as const) {
    const result = await applyEntityTx(registered.env, registered.state, { type: 'registerCrossJurisdictionSwap', data: { route: repeat } });
    expect(result.skippedError?.split(':')[0]).toBe(refusal);
    expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(route);
    expect(result.accountTxs ?? []).toEqual([]);
  }
  const book = context(crossJurisdictionBookOwnerRef(route) === entity('02') ? 'sourceHub' : 'targetHub');
  const admit = (state: EntityState, repeat: CrossJurisdictionSwapRoute) =>
    applyEntityTx(book.env, state, { type: 'admitCrossJurisdictionBookOrder', data: { route: repeat } });
  const { newState } = await admit(book.state, route);
  const held = newState.crossJurisdictionBookAdmissions!.values().next().value;
  expect(held).toMatchObject({ status: 'admitted', route });
  expect((await admit(newState, otherPull)).skippedError).toContain('CROSS_J_BOOK_ADMIT_ROUTE_INVALID');
  const repeated = await admit(newState, route);
  expect(repeated.skippedError).toBeUndefined();
  expect(repeated.newState.crossJurisdictionBookAdmissions!.values().next().value).toEqual(held);
  expect(repeated.newState.crossJurisdictionSwaps!.get(route.orderId)).toEqual(newState.crossJurisdictionSwaps!.get(route.orderId));
});

for (const status of ['partially_filled', 'clear_requested'] as const) test(`a removal ACK with other amounts for the same step of a ${status} order is refused`, async () => {
  const { state, env } = context('sourceHub');
  const step = { status, fillSeq: 1, cumulativeFillRatio: 7_282, executionSourceAmount: 100n, executionTargetAmount: 100n };
  const route = { ...resting(), ...step };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const account = getTestAccountForWrite(state, entity('01'));
  account.status = 'dispute_preparing';
  account.disputePrepare = { startedAt: 1_000, readyAfter: 1_000, reason: 'review', pendingOrderbookRemovalIds: [route.orderId] };
  const result = await applyEntityTx(env, state, { type: 'crossJurisdictionBookOrderRemoved', data: {
    orderId: route.orderId, sourceEntityId: entity('01'), sourceAccountId: entity('01'), removedAt: 1_000,
    route: { ...route, cumulativeFillRatio: 14_564, executionSourceAmount: 200n, executionTargetAmount: 200n },
  } });
  expect(result.skippedError).toContain('CROSS_J_EXECUTION_NOTICE_CONFLICT');
  expect(result.newState.crossJurisdictionSwaps!.get(route.orderId)).toMatchObject(step);
  expect(result.newState.accounts.get(entity('01'))!.disputePrepare!.pendingOrderbookRemovalIds).toEqual([route.orderId]);
});

/** Another Entity's book may still trade a resting order, and the registry keeps the first ratio. */
test('a source claim waits until the book of another Entity confirms the removal', () => {
  const route = { ...resting(), cumulativeFillRatio: 100 };
  const pull = route.sourcePull!;
  const evaluator = addr('55');
  const signed = getTestAccountForWrite(context('sourceHub').state, entity('01'));
  putTestAccountPull(signed, pull.pullId, { ...pull, amount: pull.signedAmount, claimedRatio: 0,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'), createdHeight: 0, createdTimestamp: 1_000 });
  const proofbody = buildAccountProofBody(signed, evaluator).proofBodyStruct;
  for (const [status, owner, claims] of [
    ['partially_filled', entity('03'), 0], ['clear_requested', entity('03'), 1], ['partially_filled', entity('02'), 1],
  ] as const) {
    const { state } = context('sourceHub');
    state.crossJurisdictionSwaps!.set(route.orderId, { ...route, status, bookOwnerEntityId: owner });
    expect(queueSourceHubClaimRegistrationsForAccount(state, entity('01'), 'review-seed', proofbody, evaluator)).toHaveLength(claims);
  }
});

/** The last trade may still be on its way from the book, so an expired order closes at the book's own amounts. */
test('an expired order in the book of another Entity closes only after the removal is confirmed', async () => {
  const { state, env } = context('sourceHub');
  state.timestamp = 61_000;
  env.state.timestamp = 61_000;
  const route: CrossJurisdictionSwapRoute = { ...buildPreparedCrossJurisdictionRoute(
    { ...intent(), bookOwnerEntityId: entity('03'), bookHubSignerId: addr('33') }, { runtimeSeed: 'review-seed', now: 1000 }), status: 'resting' };
  const account = getTestAccountForWrite(state, entity('01'));
  const pull = route.sourcePull!;
  putTestAccountPull(account, pull.pullId, { ...pull, amount: pull.signedAmount, claimedRatio: 0,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'), createdHeight: 0, createdTimestamp: 1_000 });
  putTestAccountSwapOffer(account, { offerId: route.orderId, ...getStaticSwapTokenDimensions(1, 1),
    giveTokenId: 1, giveAmount: 1_000n, wantTokenId: 1, wantAmount: 900n, maxFee: 0n, minNetReceive: 900n,
    priceTicks: 900n, timeInForce: 0, makerIsLeft: true, createdHeight: 0, crossJurisdiction: route });
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const swept = handleOrderbookSweepCrossJurisdictionEntityTx(env, state, { type: 'orderbookSweepCrossJurisdiction', data: { orderId: route.orderId } });
  expect(swept.accountTxs).toEqual([]);
  expect(swept.newState.crossJurisdictionSwaps!.get(route.orderId)!.status).toBe('resting');
  expect(swept.outputs).toMatchObject([{ entityId: entity('03'), entityTxs: [{ type: 'removeCrossJurisdictionBookOrder',
    data: { orderId: route.orderId, sourceEntityId: entity('01'), sourceAccountId: entity('01') } }] }]);

  const traded = { status: 'partially_filled' as const, fillSeq: 1, cumulativeFillRatio: 32_768, executionSourceAmount: 501n, executionTargetAmount: 450n };
  const confirmed = await applyEntityTx(env, swept.newState, { type: 'crossJurisdictionBookOrderRemoved', data: {
    orderId: route.orderId, sourceEntityId: entity('01'), sourceAccountId: entity('01'), removedAt: 61_000, route: { ...route, ...traded } } });
  expect(confirmed.skippedError).toBeUndefined();
  expect(confirmed.newState.crossJurisdictionSwaps!.get(route.orderId)).toMatchObject({ ...traded, status: 'clear_requested' });
  expect(confirmed.outputs).toMatchObject([{ entityId: entity('02'), entityTxs: [{ type: 'requestCrossJurisdictionClear' }] }]);
});

test('a fill notice without its step or totals never reaches the reducer', () => {
  const data = { orderId: 'review-route', fillSeq: 1, cumulativeExecutionSourceAmount: 1n, cumulativeExecutionTargetAmount: 1n, cancelRemainder: true };
  validateEntityTx({ type: 'crossJurisdictionFillNotice', data }, 'T');
  for (const field of ['orderId', 'fillSeq', 'cumulativeExecutionSourceAmount', 'cumulativeExecutionTargetAmount'] as const) {
    const { [field]: _missing, ...rest } = data;
    expect(() => validateEntityTx({ type: 'crossJurisdictionFillNotice', data: rest }, 'T')).toThrow();
  }
});

test('a source offer names the id and the tokens of its route', () => {
  const route = resting();
  const { state } = context('sourceHub');
  const account = getTestAccountForWrite(state, entity('01')).state;
  const offer = (giveTokenId: number, wantTokenId: number, offerId = route.orderId) => validateCrossJurisdictionSourceBinding(account, { type: 'swap_offer', data: {
    offerId, ...getStaticSwapTokenDimensions(1, 1), giveTokenId, giveAmount: 1_000n, wantTokenId, wantAmount: 900n,
    maxFee: 0n, minNetReceive: 900n, priceTicks: 900n, timeInForce: 0, crossJurisdiction: route } });
  expect(offer(1, 3)).toBe('Cross-j offer token route mismatch');
  expect(offer(3, 1)).toBe('Cross-j offer token route mismatch');
  expect(offer(1, 1)).not.toBe('Cross-j offer token route mismatch');
  expect(offer(1, 1, 'another')).toBe('Cross-j offer id is not the route order id');
});
