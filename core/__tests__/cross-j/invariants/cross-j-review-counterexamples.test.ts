import { expect, test } from 'bun:test';
import { applyEntityTx } from '../../../entity/tx/apply';
import { createEmptyEnv } from '../../../runtime';
import { buildPreparedCrossJurisdictionRoute, buildCrossJurisdictionPullBinding, cloneCrossJurisdictionRoute, deriveCrossJurisdictionPrivateSeed, withCanonicalCrossJurisdictionRouteHash } from '../../../extensions/cross-j';
import { getPullLockAdmissionError } from '../../../account/tx/handlers/settlement/pull';
import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { deriveDelta } from '../../../account/utils';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { applySourceHubCrossJurisdictionFillProgress } from '../../../entity/tx/handlers/account-cross-j-followups';
import { processOrderbookCancels } from '../../../entity/tx/handlers/account/index';
import { crossJurisdictionBookAdmissionKeyFor } from '../../../extensions/cross-j/orderbook';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { AccountTx } from '../../../types/account';
import { addReplica, addr, entity, makeJurisdiction, jref, makeState, installJurisdictions, getTestAccountForWrite, putTestAccountDelta } from '../../helpers/cross-j';
import { selectCrossJOpeningAccountProposalTxs } from '../../../entity/transition/cross-j-proposer-materialization';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';
import { hasProposableAccount } from '../../../entity/consensus/account/work-index';
import { LIMITS } from '../../../config/constants';
import type { EntityState } from '../../../entity/types';
import { readEntityFrameEvents } from '../../../entity/frame-events';
import { computeEntityConsensusSectionDigestsCold } from '../../../entity/consensus/state-root';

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
  const route = { ...resting(), fillSeq: 1, cumulativeFillRatio: 100, fillNumerator: 100n, fillDenominator: 65535n, executionSourceAmount: 1n, executionTargetAmount: 1n };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  let caught: unknown;
  try { applySourceHubCrossJurisdictionFillProgress(env, state, { orderId: route.orderId, routeHash: route.routeHash!, fillSeq: 1, cumulativeFillRatio: 100, cumulativeExecutionSourceAmount: 2n, cumulativeExecutionTargetAmount: 1n }, [], []); } catch (error) { caught = error; }
  expect(caught).toMatchObject({ disposition: 'reject', code: 'CROSS_J_EXECUTION_NOTICE_CONFLICT' });
});

test('review 13: private seed whitespace canonicalizes before hashing', () => {
  expect(deriveCrossJurisdictionPrivateSeed(' review-seed\n', intent())).toBe(deriveCrossJurisdictionPrivateSeed('review-seed', intent()));
});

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
