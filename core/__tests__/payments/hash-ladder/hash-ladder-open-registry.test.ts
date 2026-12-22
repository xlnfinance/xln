import { expect, test } from 'bun:test';

import { deriveSignerAddressSync } from '../../../account/crypto';
import { applyEntityTx } from '../../../entity/tx/apply';
import { queueSourceReveal } from '../../../entity/tx/j-events-htlc';
import { getPullLockAdmissionError } from '../../../account/tx/handlers/settlement/pull';
import { computeEntityConsensusSectionDigestsCold } from '../../../entity/consensus/state-root';
import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import type { EntityState } from '../../../entity/types';
import {
  buildCrossJurisdictionPullBinding,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  deriveCrossJurisdictionPrivateSeed,
} from '../../../extensions/cross-j';
import { crossJurisdictionBookOwnerRef } from '../../../extensions/cross-j/orderbook';
import { revealWitness } from '../../../protocol/htlc/registry-slot';
import { createEmptyEnv } from '../../../runtime';
import type { CrossJurisdictionPullLeg, CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import {
  entity, installJurisdictions, jref, makeJurisdiction, makeState, registerTestSigner, registryRevealEvent, secret,
} from '../../helpers/cross-j';
import { applyJEventRange } from '../../helpers/j-history';

/**
 * The reveal registry takes a write from anyone. These are the ways a stranger, the hub or the user could try to turn
 * that into a smaller payout, a stopped Runtime or somebody else's gas bill.
 */
const SEED = 'open-registry';
const sourceJ = makeJurisdiction('source', 1, '11', '12');
const targetJ = makeJurisdiction('target', 2, '21', '22');
const PARTIES = {
  sourceUser: { self: '01', peer: '02', slot: '1', jurisdiction: sourceJ },
  sourceHub: { self: '02', peer: '01', slot: '2', jurisdiction: sourceJ },
  targetHub: { self: '03', peer: '04', slot: '3', jurisdiction: targetJ },
  targetUser: { self: '04', peer: '03', slot: '4', jurisdiction: targetJ },
} as const;
const signerOf = (role: keyof typeof PARTIES) => deriveSignerAddressSync(SEED, PARTIES[role].slot);

const resting = (): CrossJurisdictionSwapRoute => ({
  ...buildPreparedCrossJurisdictionRoute({
    orderId: 'open-registry', makerEntityId: entity('01'), hubEntityId: entity('02'),
    sourceSignerId: signerOf('sourceUser'), sourceHubSignerId: signerOf('sourceHub'),
    targetHubSignerId: signerOf('targetHub'), targetSignerId: signerOf('targetUser'),
    source: { jurisdiction: jref(sourceJ), entityId: entity('01'), counterpartyEntityId: entity('02'), tokenId: 1, amount: 1000n },
    target: { jurisdiction: jref(targetJ), entityId: entity('03'), counterpartyEntityId: entity('04'), tokenId: 1, amount: 900n },
    sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    status: 'intent', createdAt: 1000, updatedAt: 1000, expiresAt: 61_000,
  }, { runtimeSeed: SEED, now: 1000 }),
  status: 'resting',
});

const party = (role: keyof typeof PARTIES) => {
  const { self, peer, slot, jurisdiction } = PARTIES[role];
  const env = createEmptyEnv(SEED);
  env.quietRuntimeLogs = true;
  env.state.timestamp = 1000;
  installJurisdictions(env, sourceJ, targetJ);
  const signer = registerTestSigner(env, SEED, slot);
  const route = resting();
  const reveal = (fillRatio: number) =>
    buildCrossJurisdictionPullReveal(route, fillRatio, deriveCrossJurisdictionPrivateSeed(SEED, route));
  const state = makeState(entity(self), signer, jurisdiction, entity(peer));
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  let height = state.lastFinalizedJHeight;
  /** One finalized chain event; the caller decides who paid for it, the Runtime cannot tell. */
  const observe = async (on: EntityState, pull: CrossJurisdictionPullLeg, fillRatio: number) => {
    height += 1;
    return applyJEventRange(on, {
      from: signer, event: registryRevealEvent(pull, reveal(fillRatio)), observedAt: env.state.timestamp,
      jurisdictionRef: jref(jurisdiction), blockNumber: height,
      blockHash: secret(height.toString(16).padStart(2, '0')), transactionHash: secret('ee'),
    }, env);
  };
  return { env, state, route, reveal, observe };
};

const stored = (state: EntityState, { orderId }: CrossJurisdictionSwapRoute) => state.crossJurisdictionSwaps!.get(orderId)!;

const ORDERS: readonly (readonly number[])[] = [
  [1, 0x0fff, 0x1000, 65_535], [65_535, 0x1000, 0x0fff, 1], [0x1000, 1, 65_535, 0x0fff], [0x0fff, 0x0fff, 0x1000, 0x1000],
];

for (const role of ['sourceUser', 'sourceHub', 'targetHub', 'targetUser'] as const) {
  test(`${role}: reveals from strangers in any order leave the highest ratio and stop nothing`, async () => {
    const leg = role.startsWith('source') ? 'source' : 'target';
    for (const ratios of ORDERS) {
      const { state, route, observe } = party(role);
      const pull = route[`${leg}Pull`]!;
      let current = state;
      let highest = 0;
      for (const ratio of ratios) {
        highest = Math.max(highest, ratio);
        const result = await observe(current, pull, ratio);
        current = result.newState;
        expect(stored(current, route)[`${leg}RegistryFillRatio`]).toBe(highest);
        // However many of them arrive, they make this Entity no work: carrying a reveal on is not a transition.
        expect(result.outputs).toEqual([]);
        expect(result.accountTxs ?? []).toEqual([]);
      }
      const { [`${leg}RegistryFillRatio`]: _recorded, ...untouched } = stored(current, route);
      expect(untouched).toEqual(route as typeof untouched);
    }
  });
}

test("a reveal in another slot of the same ladder changes neither leg's ratio", async () => {
  for (const role of ['sourceUser', 'targetUser'] as const) {
    const { state, route, observe } = party(role);
    const own = role === 'sourceUser' ? route.sourcePull! : route.targetPull!;
    const sibling = role === 'sourceUser' ? route.targetPull! : route.sourcePull!;
    let current = state;
    // The other leg's deadline on this chain, then the neighbouring seconds, then another ladder.
    for (const pull of [
      sibling, { ...own, deadline: own.deadline - 1 }, { ...own, deadline: own.deadline + 1 },
      { ...own, partialRoot: secret('ab') },
    ]) {
      const result = await observe(current, pull, 65_535);
      current = result.newState;
      expect(result.outputs).toEqual([]);
    }
    expect(stored(current, route)).toEqual(route);
  }
});

test("a stranger's smaller Source reveal does not stop the hub from registering its own", async () => {
  const { state, route, reveal, observe } = party('sourceHub');
  const { newState } = await observe(state, route.sourcePull!, 0x0123);
  const candidate = createEntityFrameCandidateState(newState);
  expect(queueSourceReveal(candidate, route.orderId, reveal(0x1234))).toBe('queued');
  expect(candidate.jBatchState!.batch.hashLadderRegistrations).toMatchObject([
    { deadline: route.sourcePull!.deadline, witness: { fillRatio: 0x1234 } },
  ]);
});

test('no peer can hand this Entity registry evidence: it would skip its own reveal and lose the leg', async () => {
  const evidence = (reveal: ReturnType<typeof party>['reveal']) => ({
    sourceRegistryFillRatio: 65_535,
    targetRegistryFillRatio: 65_535,
    sourceReveal: revealWitness(reveal(0x1000)),
  }) satisfies Partial<CrossJurisdictionSwapRoute>;

  for (const role of ['sourceHub', 'targetHub', 'sourceUser', 'targetUser'] as const) {
    const { env, state, route, reveal } = party(role);
    state.crossJurisdictionSwaps!.delete(route.orderId);
    for (const [field, value] of Object.entries(evidence(reveal))) {
      const refused = await applyEntityTx(env, state, {
        type: 'registerCrossJurisdictionSwap', data: { route: { ...route, [field]: value } },
      });
      expect(refused.skippedError).toContain('CROSS_J_REGISTER_ROUTE_NOT_OPENING');
      expect(refused.newState.crossJurisdictionSwaps!.has(route.orderId)).toBe(false);
      expect(refused.accountTxs ?? []).toEqual([]);
      expect(refused.outputs).toEqual([]);
    }
    const clean = await applyEntityTx(env, state, { type: 'registerCrossJurisdictionSwap', data: { route } });
    expect(clean.skippedError).toBeUndefined();
    expect(stored(clean.newState, route)).toEqual(route);
  }

  // A book message carries another Hub's view. The book keeps only the opening terms.
  const { state, route, reveal } = party('targetUser');
  const book = party(crossJurisdictionBookOwnerRef(route) === entity('02') ? 'sourceHub' : 'targetHub');
  book.state.crossJurisdictionSwaps!.delete(route.orderId);
  const admitted = await applyEntityTx(book.env, book.state, {
    type: 'admitCrossJurisdictionBookOrder', data: { route: { ...route, ...evidence(reveal) } },
  });
  expect(admitted.skippedError).toBeUndefined();
  expect(admitted.newState.crossJurisdictionBookAdmissions!.values().next().value).toMatchObject({ status: 'admitted', route });
  expect(stored(admitted.newState, route)).toEqual(route);

  // A signed bilateral opening must already be clean.
  const account = state.accounts.get(entity('03'))!.state;
  const lock = (opening: CrossJurisdictionSwapRoute) => getPullLockAdmissionError(account, {
    type: 'cross_pull_lock',
    data: {
      pullId: opening.targetPull!.pullId, tokenId: opening.targetPull!.tokenId, amount: opening.targetPull!.signedAmount,
      fullHash: opening.targetPull!.fullHash, partialRoot: opening.targetPull!.partialRoot,
      deadline: opening.targetPull!.deadline,
      crossJurisdiction: buildCrossJurisdictionPullBinding(opening, 'target'), crossJurisdictionRoute: opening,
    },
  });
  expect(lock(route)).toBeNull();
  for (const [field, value] of Object.entries(evidence(reveal))) {
    expect(lock({ ...route, [field]: value })).toContain('zero-progress');
  }
});

test('a finished route records a late reveal and does nothing else', async () => {
  for (const leg of ['source', 'target'] as const) {
    for (const status of ['settled', 'cancelled', 'expired'] as const) {
      const { state, route, observe } = party(`${leg}User`);
      state.crossJurisdictionSwaps!.set(route.orderId, { ...route, status });
      const before = computeEntityConsensusSectionDigestsCold(state);
      const { newState, outputs } = await observe(state, route[`${leg}Pull`]!, 65_535);
      expect(outputs).toEqual([]);
      expect(stored(newState, route)).toEqual({ ...route, status, [`${leg}RegistryFillRatio`]: 65_535 });
      // The frame that failed or was replayed starts from the same bytes.
      expect(computeEntityConsensusSectionDigestsCold(state)).toEqual(before);
    }
  }
});
