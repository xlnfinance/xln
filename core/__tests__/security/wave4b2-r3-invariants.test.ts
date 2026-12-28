/**
 * Formal invariants & counterexample tests for Wave 4B-2 Round 3 (per AGENTS.md after 2nd AMEND).
 *
 * INV-W4B2-1 (Dispute counter-route continuity across board rotation):
 *   While a dispute is open (`activeDispute.observedOnChain === true`) and the non-starter holds a
 *   stronger proof (`selection.shouldUseCounterProof`), if `nowSec < T` and a board rotation moves
 *   the proof from `'current'` to `'grace'` (or `'stale'`), the deadline hook MUST queue a
 *   `counterDispute` and broadcast before `T`. At/after `T` with `selectedCounterNonce === undefined`,
 *   reveal-free `'grace'` proofs remain eligible for 1-tx `disputeFinalize` (matching `Court.sol:583`),
 *   while reveal-bearing and `'stale'` proofs stay blocked.
 *
 * INV-W4B2-2 (Stale/missing Hanko deferral preserves HTLC reveal & timelock bound):
 *   When `processSecretAckTimeout` encounters a stale, domain-less, or empty (`'0x'`) peer Hanko:
 *   (a) it defers BEFORE checking `disputeStartsFull`, advancing both `secretAckStartedAt` and
 *       `secretAckDeadlineAt` strictly past `now`:
 *       - while `now < lock.timelock - 1_000`, clamped to `Math.min(now + 60_000, lock.timelock - 1_000)`
 *         (so `now < nextTriggerAt <= timelockMs - 1_000`);
 *       - in the last second (`now >= lock.timelock - 1_000`), set to `now + 60_000` (after emitting
 *         any needed on-chain reveal immediately) to prevent a 0ms spin while the lock expires;
 *   (b) if `awaitsOnChainReveal` is true, it emits `batchAddRevealSecret` + broadcast immediately;
 *   (c) once the Account is frozen (`dispute_preparing` / `disputed`), `secretDueAt` clamps to
 *       `<= state.timestamp` and `processSecretAckTimeout` reveals immediately regardless of any
 *       previously deferred future `secretAckStartedAt`.
 *
 * INV-W4B2-3 (Non-empty Hanko gate):
 *   Placeholder Hanko values (`undefined`, `''`, `'0x'`, length <= 2) never shadow a real Hanko in
 *   `resolveEffectiveCounterpartyDisputeProof` and never pass `handlePrepareDispute` freeze checks.
 *
 * INV-W4B2-4 (Transport error preservation & ephemeral wipe):
 *   When `ws.close(4011, ...)` throws on a broken socket, the original send error is preserved while
 *   the client refuses subsequent unkeyed sends.
 */
import { expect, test } from 'bun:test';
import { Wallet, ethers } from 'ethers';
import { createEmptyEnv } from '../../runtime';
import { registerSignerKey } from '../../account/crypto';
import { applyJEventRange } from '../helpers/j-history';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../jurisdiction/machine/board-registry';
import { buildBoardQuorumHanko } from '../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays } from '../../hanko/claims';
import { createDisputeProofHashWithNonce } from '../../protocol/dispute/proof-builder';
import { buildAccountProofBodyFromJurisdictions } from '../../account/consensus/helpers';
import { initJBatch, J_BATCH_CONTRACT_LIMITS } from '../../jurisdiction/machine/batch';
import { processDisputeDeadlineHook } from '../../entity/scheduler/dispute-deadline-hook';
import { earliestDerivedDeadline } from '../../entity/scheduler/derived-deadlines';
import { processDueHooks } from '../../entity/scheduler/due-hooks';
import { createDueHookPlan } from '../../entity/scheduler/due-hook-types';
import { handleDisputeFinalize } from '../../entity/tx/handlers/dispute/finalize';
import { handlePrepareDispute } from '../../entity/tx/handlers/dispute';
import { handleJBroadcast } from '../../entity/tx/handlers/j-batch/j-broadcast';
import { resolveEffectiveCounterpartyDisputeProof } from '../../account/tx/handlers/j-events/finality';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../entity/state/persistent-account-map';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { makeAccount, makeState } from '../helpers/cross-j';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import { readEntityFrameEvents } from '../../entity/frame-events';
import { toEntityId } from '../../protocol/identity';
import type { AccountReplica, HtlcLock } from '../../types/account';
import type { EntityState } from '../../entity/types';

const CHAIN_ID = 31337;
const DEPOSITORY = `0x${'33'.repeat(20)}`;
const ENTITY_REGISTRY = `0x${'44'.repeat(20)}`;
const CLAUSE_EVALUATOR = `0x${'55'.repeat(20)}`;
const ACCOUNT_CONTRACT = `0x${'66'.repeat(20)}`;
const LOCAL_ENTITY_ID = `0x${'11'.repeat(32)}`;
const PEER_ENTITY_ID = `0x${'22'.repeat(32)}`;
const ZERO_SEED = `0x${'00'.repeat(32)}`;

const makeBoardFixture = (graceUntilSec: number, rotated: boolean) => {
  const env = createEmptyEnv('wave4b2-r3-board-fixture');
  env.state.jReplicas.set('local', {
    chainId: CHAIN_ID,
    contracts: {
      depository: DEPOSITORY,
      entityRegistry: ENTITY_REGISTRY,
      account: ACCOUNT_CONTRACT,
      clauseEvaluator: CLAUSE_EVALUATOR,
    },
  } as never);
  const oldWallet = new Wallet(`0x${'01'.repeat(32)}`);
  const newWallet = new Wallet(`0x${'02'.repeat(32)}`);
  const localWallet = new Wallet(`0x${'03'.repeat(32)}`);
  const delays = resolveHankoBoardDelays();
  const oldBoardHash = hashHankoBoardClaim({
    entityId: `0x${'00'.repeat(32)}`,
    members: [{ entityId: ethers.zeroPadValue(oldWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const newBoardHash = hashHankoBoardClaim({
    entityId: `0x${'00'.repeat(32)}`,
    members: [{ entityId: ethers.zeroPadValue(newWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const jurisdiction = {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
    entityRegistryAddress: ENTITY_REGISTRY,
  };
  let certifiedBoardState = undefined;
  const events: Parameters<typeof applyCertifiedBoardRegistryEvent>[3][] = [
    {
      type: 'FoundationBootstrapped',
      data: {
        boardHash: oldBoardHash,
      },
      blockNumber: 1,
      blockHash: `0x${'a1'.repeat(32)}`,
      transactionHash: `0x${'b1'.repeat(32)}`,
      logIndex: 0,
    },
    {
      type: 'EntityRegistered',
      data: {
        entityId: PEER_ENTITY_ID,
        entityNumber: BigInt(PEER_ENTITY_ID).toString(),
        boardHash: oldBoardHash,
      },
      blockNumber: 2,
      blockHash: `0x${'a2'.repeat(32)}`,
      transactionHash: `0x${'b2'.repeat(32)}`,
      logIndex: 0,
    },
    ...(rotated
      ? [{
          type: 'BoardActivated' as const,
          data: {
            entityId: PEER_ENTITY_ID,
            newBoardHash,
            previousBoardHash: oldBoardHash,
            previousBoardValidUntil: String(graceUntilSec),
            boardEpoch: '1',
          },
          blockNumber: 3,
          blockHash: `0x${'a3'.repeat(32)}`,
          transactionHash: `0x${'b3'.repeat(32)}`,
          logIndex: 0,
        }]
      : []),
  ];
  for (const event of events) {
    const applied = applyCertifiedBoardRegistryEvent(
      certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      event,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    certifiedBoardState = applied.state;
  }
  return { env, oldWallet, newWallet, localWallet, jurisdiction, certifiedBoardState };
};

const makeDisputeAccount = (
  fixture: ReturnType<typeof makeBoardFixture>,
  startSec: number,
  timeoutSec: number,
  nonce: number,
  locks?: Iterable<readonly [string, HtlcLock]>,
): AccountReplica => {
  const base = makeAccount(LOCAL_ENTITY_ID, PEER_ENTITY_ID, {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
  });
  base.state.watchSeed = ZERO_SEED;
  base.state.disputeConfig = { leftResponseSeconds: 60, rightResponseSeconds: 60 };
  if (locks) {
    base.state.locks = PersistentAccountStateMap.fromEntries('locks', locks);
  }
  base.status = 'disputed';
  base.currentHeight = nonce;
  base.proofHeader = { fromEntity: LOCAL_ENTITY_ID, toEntity: PEER_ENTITY_ID, nextProofNonce: nonce + 1 };
  base.activeDispute = {
    starterEntityId: PEER_ENTITY_ID,
    startedByLeft: false,
    initialProofbodyHash: `0x${'dd'.repeat(32)}`,
    initialNonce: nonce - 1,
    initialProposerIsLeft: false,
    disputeStartTimestamp: startSec,
    disputeTimeout: timeoutSec,
    leftResponseSeconds: 60,
    rightResponseSeconds: 60,
    jNonce: 1,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
    starterCounterProofbodyHash: ZERO_SEED,
    observedBlockNumber: 10,
    observedOnChain: true,
    finalizeQueued: false,
  };
  const { proofBodyHash: bodyHash } = buildAccountProofBodyFromJurisdictions(fixture.env.state, base);
  const disputeHash = createDisputeProofHashWithNonce(
    { leftEntity: LOCAL_ENTITY_ID, rightEntity: PEER_ENTITY_ID, watchSeed: ZERO_SEED },
    bodyHash,
    { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY },
    nonce,
    false,
  );
  const peerHanko = buildBoardQuorumHanko({
    entityId: PEER_ENTITY_ID,
    hash: disputeHash,
    validators: [fixture.oldWallet.address.toLowerCase()],
    shares: { [fixture.oldWallet.address.toLowerCase()]: 1n },
    threshold: 1n,
    privateKeysByAddress: new Map([[fixture.oldWallet.address, fixture.oldWallet.privateKey]]),
  });
  base.currentFrame = {
    ...base.currentFrame,
    height: nonce,
    stateHash: `0x${'cc'.repeat(32)}`,
    proofBodyHash: bodyHash,
  };
  base.counterpartyDisputeProofHanko = peerHanko;
  base.counterpartyDisputeProofNonce = nonce;
  base.counterpartyDisputeProofProposerIsLeft = false;
  base.counterpartyDisputeProofBodyHash = bodyHash;
  base.counterpartyDisputeHash = disputeHash;
  return base;
};

const makeEntityState = (
  fixture: ReturnType<typeof makeBoardFixture>,
  account: AccountReplica,
  timestampMs: number,
): EntityState => {
  const state = makeState(LOCAL_ENTITY_ID, fixture.localWallet.address.toLowerCase(), {
    name: 'local',
    address: 'rpc://local',
    chainId: CHAIN_ID,
    blockTimeMs: 1_000,
    depositoryAddress: DEPOSITORY,
    entityRegistryAddress: ENTITY_REGISTRY,
  });
  state.timestamp = timestampMs;
  state.certifiedBoardState = fixture.certifiedBoardState;
  state.jBatchState = initJBatch();
  state.paybook = { entries: new Map(), feesEarned: 0n } as never;
  state.accounts = new EntityAccountCandidateMap(
    PersistentEntityAccountMap.fromEntries(
      [[toEntityId(PEER_ENTITY_ID), account]],
      LOCAL_ENTITY_ID,
      computeEntityAccountValueHash,
    ),
  );
  return state;
};

test('CE-1 (INV-W4B2-1): mid-dispute rotation current->grace queues counterDispute on deadline hook before T', () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = startSec + 600;
  const fixture = makeBoardFixture(graceUntilSec, true);
  const account = makeDisputeAccount(fixture, startSec, timeoutSec, 5);
  const state = makeEntityState(fixture, account, (startSec + 10) * 1000);
  const replica = { entityId: LOCAL_ENTITY_ID, state } as unknown as Parameters<typeof processDisputeDeadlineHook>[2];
  const plan = createDueHookPlan();
  const hook = {
    id: `dispute-deadline:${PEER_ENTITY_ID}`,
    triggerAt: state.timestamp,
    type: 'dispute_deadline' as const,
    data: { accountId: PEER_ENTITY_ID },
  };
  processDisputeDeadlineHook(
    fixture.env,
    hook,
    replica,
    { accountChanges: new Set(), namedHooks: new Set([hook.id]) } as never,
    10,
    plan,
  );
  expect(state.jBatchState?.batch.counterDisputes).toHaveLength(1);
  expect(state.jBatchState?.batch.counterDisputes[0]?.counterNonce).toBe(5);
  expect(plan.shouldBroadcastQueuedDisputeFinalizations).toBe(true);
  expect(plan.disputeFinalizeCounterparties.size).toBe(0);
});

test('CE-1b (INV-W4B2-1 / Opus P3-1): BoardActivated wakes sleeping dispute-deadline hook before T', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = startSec + 600;
  const fixture = makeBoardFixture(graceUntilSec, false);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));
  const delays = resolveHankoBoardDelays();
  const oldBoardHash = hashHankoBoardClaim({
    entityId: `0x${'00'.repeat(32)}`,
    members: [{ entityId: ethers.zeroPadValue(fixture.oldWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const newBoardHash = hashHankoBoardClaim({
    entityId: `0x${'00'.repeat(32)}`,
    members: [{ entityId: ethers.zeroPadValue(fixture.newWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const account = makeDisputeAccount(fixture, startSec, timeoutSec, 5);
  const state = makeEntityState(fixture, account, (startSec + 10) * 1000);
  // Seed a sleeping dispute-deadline hook waiting until T.
  state.crontabState!.hooks.set(`dispute-deadline:${PEER_ENTITY_ID}`, {
    id: `dispute-deadline:${PEER_ENTITY_ID}`,
    triggerAt: timeoutSec * 1000,
    type: 'dispute_deadline',
    data: { accountId: PEER_ENTITY_ID },
  });
  const applied = await applyJEventRange(state, {
    from: localSigner,
    jurisdictionRef: state.config.jurisdiction!.name,
    observedAt: state.timestamp,
    blockNumber: 3,
    blockHash: `0x${'a3'.repeat(32)}`,
    transactionHash: `0x${'b3'.repeat(32)}`,
    event: {
      type: 'BoardActivated',
      data: {
        entityId: PEER_ENTITY_ID,
        newBoardHash,
        previousBoardHash: oldBoardHash,
        previousBoardValidUntil: String(graceUntilSec),
        boardEpoch: '1',
        encodedBoard: '0x',
      },
    } as never,
  }, fixture.env);
  const woken = applied.newState.crontabState?.hooks.get(`dispute-deadline:${PEER_ENTITY_ID}`);
  expect(woken?.triggerAt).toBe(applied.newState.timestamp);
  const replica = { entityId: LOCAL_ENTITY_ID, state: applied.newState } as unknown as Parameters<typeof processDisputeDeadlineHook>[2];
  const plan = createDueHookPlan();
  processDisputeDeadlineHook(
    fixture.env,
    woken as Parameters<typeof processDisputeDeadlineHook>[1],
    replica,
    { accountChanges: new Set(), namedHooks: new Set([woken!.id]) } as never,
    3,
    plan,
  );
  expect(applied.newState.jBatchState?.batch.counterDisputes).toHaveLength(1);
  expect(applied.newState.jBatchState?.batch.counterDisputes[0]?.counterNonce).toBe(5);
  expect(plan.shouldBroadcastQueuedDisputeFinalizations).toBe(true);
});

test('CE-2b (INV-W4B2-1 / Astra P1): late DisputeStarted at/after T with reveal-free grace proof preserves stronger N+1 finalize', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = startSec + 600;
  const fixture = makeBoardFixture(graceUntilSec, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const account = makeDisputeAccount(fixture, startSec, timeoutSec, 5);
  const peerHanko = account.counterpartyDisputeProofHanko;
  // Build a distinct stale initial ProofBody (nonce 4, same clock, different offdelta).
  const staleBodyAccount = makeAccount(LOCAL_ENTITY_ID, PEER_ENTITY_ID, {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
  });
  staleBodyAccount.state.watchSeed = ZERO_SEED;
  staleBodyAccount.state.disputeConfig = { leftResponseSeconds: 60, rightResponseSeconds: 60 };
  const baseDelta = staleBodyAccount.state.deltas.get(1)!;
  staleBodyAccount.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, { ...baseDelta, offdelta: 1n }]]);
  const { proofBodyHash: initialBodyHash, proofBodyStruct: initialBody } =
    buildAccountProofBodyFromJurisdictions(fixture.env.state, staleBodyAccount);

  // Active account (dispute not yet observed on-chain) sees DisputeStarted AFTER T, inside 7d grace.
  account.status = 'active';
  delete account.activeDispute;
  const state = makeEntityState(fixture, account, (timeoutSec + 5) * 1000);
  const applied = await applyJEventRange(state, {
    from: localSigner,
    jurisdictionRef: state.config.jurisdiction!.name,
    observedAt: state.timestamp,
    blockNumber: 4,
    blockHash: `0x${'a4'.repeat(32)}`,
    transactionHash: `0x${'b4'.repeat(32)}`,
    event: {
      type: 'DisputeStarted',
      data: {
        sender: PEER_ENTITY_ID,
        counterentity: LOCAL_ENTITY_ID,
        nonce: '4',
        proposerIsLeft: false,
        proofbodyHash: initialBodyHash,
        initialProofbody: initialBody,
        watchSeed: ZERO_SEED,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofbodyHash: ZERO_SEED,
        disputeStartTimestamp: startSec,
        disputeTimeout: timeoutSec,
        leftResponseSeconds: 60,
        rightResponseSeconds: 60,
      },
    } as never,
  }, fixture.env);
  // R2B-6: Preserve initialNonce=4 / sig='0x' reserve exit in jBatch until we supersede it with N+1,
  // and arm dispute-deadline at +1ms (not +5000ms).
  const initialDrafts = applied.newState.jBatchState?.batch.disputeFinalizations ?? [];
  expect(initialDrafts).toHaveLength(1);
  expect(initialDrafts[0]?.finalNonce).toBe(4);
  expect(initialDrafts[0]?.sig).toBe('0x');
  expect(applied.newState.crontabState?.hooks.get(`dispute-deadline:${PEER_ENTITY_ID}`)?.triggerAt)
    .toBe(applied.newState.timestamp + 1);

  // R2: Deadline hook keeps the initial-body reserve exit in draft until handleDisputeFinalize atomically replaces it.
  const hook = {
    id: `dispute-deadline:${PEER_ENTITY_ID}`,
    triggerAt: applied.newState.timestamp + 1,
    type: 'dispute_deadline' as const,
    data: { accountId: PEER_ENTITY_ID },
  };
  const plan = createDueHookPlan();
  processDisputeDeadlineHook(
    fixture.env,
    hook,
    { entityId: LOCAL_ENTITY_ID, state: applied.newState } as unknown as Parameters<typeof processDisputeDeadlineHook>[2],
    { accountChanges: new Set(), namedHooks: new Set([hook.id]) } as never,
    4,
    plan,
  );
  expect(applied.newState.jBatchState?.batch.disputeFinalizations ?? []).toHaveLength(1);
  expect(applied.newState.jBatchState?.batch.disputeFinalizations[0]?.finalNonce).toBe(4);
  expect(plan.disputeFinalizeCounterparties.has(PEER_ENTITY_ID)).toBe(true);
  const finalized = await handleDisputeFinalize(
    applied.newState,
    { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } },
    fixture.env,
    true,
  );
  // R3 (Opus R2 P2): queueing a `'grace'` counter-finalize preserves the initial-body reserve exit
  // alongside `N=5`, and `handleJBroadcast` sends `N=5` while grace is live.
  const exits = finalized.newState.jBatchState?.batch.disputeFinalizations ?? [];
  expect(exits).toHaveLength(2);
  expect(exits[0]?.finalNonce).toBe(4);
  expect(exits[0]?.sig).toBe('0x');
  expect(exits[1]?.finalNonce).toBe(5);
  expect(exits[1]?.sig).toBe(peerHanko);
  const broadcast = await handleJBroadcast(
    finalized.newState,
    { type: 'j_broadcast', data: { automatic: true } },
    fixture.env,
  );
  const sent = broadcast.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(sent).toHaveLength(1);
  expect(sent[0]?.finalNonce).toBe(5);
  expect(sent[0]?.sig).toBe(peerHanko);
  expect(broadcast.newState.jBatchState?.batch.disputeFinalizations).toHaveLength(1);
  expect(broadcast.newState.jBatchState?.batch.disputeFinalizations[0]?.finalNonce).toBe(4);
});

test('CE-2 (INV-W4B2-1): at/after T, reveal-free grace proof finalizes 1-tx while stale proof is blocked', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = startSec + 600;
  const fixture = makeBoardFixture(graceUntilSec, true);

  // Inside 7d grace at T -> allowed 1-tx finalize matching Court.sol:583.
  const graceAccount = makeDisputeAccount(fixture, startSec, timeoutSec, 5);
  const graceState = makeEntityState(fixture, graceAccount, (timeoutSec + 1) * 1000);
  const graceRes = await handleDisputeFinalize(
    graceState,
    { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } },
    fixture.env,
    true,
  );
  expect(graceRes.newState.jBatchState?.batch.disputeFinalizations).toHaveLength(1);

  // Past 7d grace at T -> blocked (Court.sol:583 would revert E4).
  const staleAccount = makeDisputeAccount(fixture, startSec, timeoutSec, 5);
  const staleState = makeEntityState(fixture, staleAccount, (graceUntilSec + 1) * 1000);
  const staleRes = await handleDisputeFinalize(
    staleState,
    { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } },
    fixture.env,
    true,
  );
  expect(staleRes.newState.jBatchState?.batch.disputeFinalizations ?? []).toHaveLength(0);
  const events = readEntityFrameEvents(staleRes.newState);
  expect(events.some(e => e.type === 'status' && e.message.includes('can no longer be locked'))).toBe(true);
});

test('CE-3 (INV-W4B2-2): stale/empty Hanko reveals secret before deferring, clamps to timelock, bypasses full batch, and urgent frozen reveal ignores future startedAt', () => {
  const nowMs = 1_700_000_100_000;
  const timelockMs = nowMs + 20_000;
  const hashlock = `0x${'ab'.repeat(32)}`;
  const secret = `0x${'cd'.repeat(32)}`;
  const fixture = makeBoardFixture(Math.floor(nowMs / 1000) - 10, true);
  const staleAccount = makeDisputeAccount(fixture, 1_700_000_000, 1_700_000_500, 5, [[hashlock, {
    lockId: hashlock,
    hashlock,
    tokenId: 1,
    amount: 100n,
    timelock: BigInt(timelockMs),
    senderIsLeft: false,
    revealBeforeHeight: 100,
    createdHeight: 1,
    createdTimestamp: nowMs - 10_000,
  }]]);
  staleAccount.status = 'active';
  delete staleAccount.activeDispute;
  const state = makeEntityState(fixture, staleAccount, nowMs);
  state.jBatchState = initJBatch();
  // Saturate disputeStarts to verify stale-Hanko check runs BEFORE disputeStartsFull.
  state.jBatchState.batch.disputeStarts = Array.from(
    { length: J_BATCH_CONTRACT_LIMITS.maxDisputeStarts },
    () => ({} as never),
  );
  const entry = {
    hashlock,
    secret,
    inboundEntity: PEER_ENTITY_ID,
    outboundEntity: LOCAL_ENTITY_ID,
    tokenId: 1,
    amount: 100n,
    secretAckPending: true,
    secretAckStartedAt: nowMs - 5_000,
    secretAckDeadlineAt: nowMs - 1_000,
    revealedOnChain: false,
    createdTimestamp: nowMs - 10_000,
  };
  (state.paybook.entries as Map<string, unknown>).set(hashlock, entry);
  const bookIntentSlot = {
    getPaybookEntry: (_s: EntityState, key: string) => (key === hashlock ? entry : undefined),
    getPaybookEntryForWrite: (_s: EntityState, key: string) => (key === hashlock ? entry : undefined),
  };
  const replica = { entityId: LOCAL_ENTITY_ID, state } as unknown as Parameters<typeof processDueHooks>[2];
  const outputs = processDueHooks(
    fixture.env,
    [{
      id: `htlc-secret-ack-timeout:${hashlock}`,
      triggerAt: nowMs - 5_000,
      type: 'htlc_secret_ack_timeout',
      data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID },
    }],
    replica,
    { accountChanges: new Set(), bookIntentSlot } as never,
  );
  expect(state.jBatchState.batch.revealSecrets).toHaveLength(1);
  expect(outputs.some(o => o.entityTxs.some(tx => tx.type === 'j_broadcast'))).toBe(true);
  expect(entry.secretAckStartedAt).toBe(timelockMs - 1_000);
  expect(entry.secretAckDeadlineAt).toBe(timelockMs - 1_000);
  expect(staleAccount.status).toBe('active');

  // Frozen account with previously deferred future secretAckStartedAt still wakes immediately.
  entry.revealedOnChain = false;
  entry.secretAckStartedAt = nowMs + 30_000;
  entry.secretAckDeadlineAt = nowMs + 30_000;
  state.jBatchState.batch.revealSecrets = [];
  const frozenAccount = { ...staleAccount, status: 'dispute_preparing' as const };
  state.accounts = new EntityAccountCandidateMap(
    PersistentEntityAccountMap.fromEntries(
      [[toEntityId(PEER_ENTITY_ID), frozenAccount]],
      LOCAL_ENTITY_ID,
      computeEntityAccountValueHash,
    ),
  );
  expect(earliestDerivedDeadline(state)).toBe(nowMs);
  processDueHooks(
    fixture.env,
    [{
      id: `htlc-secret-ack-timeout:${hashlock}`,
      triggerAt: nowMs,
      type: 'htlc_secret_ack_timeout',
      data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID },
    }],
    replica,
    { accountChanges: new Set(), bookIntentSlot } as never,
  );
  expect(state.jBatchState.batch.revealSecrets).toHaveLength(1);

  // Empty '0x' peer Hanko also defers instead of looping prepareDispute.
  const emptyAccount = makeDisputeAccount(fixture, 1_700_000_000, 1_700_000_500, 5, [[hashlock, {
    lockId: hashlock,
    hashlock,
    tokenId: 1,
    amount: 100n,
    timelock: BigInt(nowMs + 120_000),
    senderIsLeft: false,
    revealBeforeHeight: 100,
    createdHeight: 1,
    createdTimestamp: nowMs - 10_000,
  }]]);
  emptyAccount.status = 'active';
  delete emptyAccount.activeDispute;
  emptyAccount.counterpartyDisputeProofHanko = '0x';
  const emptyState = makeEntityState(fixture, emptyAccount, nowMs);
  const emptyEntry = { ...entry, secretAckStartedAt: nowMs - 5_000, secretAckDeadlineAt: nowMs - 1_000, revealedOnChain: true };
  (emptyState.paybook.entries as Map<string, unknown>).set(hashlock, emptyEntry);
  const emptySlot = {
    getPaybookEntry: (_s: EntityState, key: string) => (key === hashlock ? emptyEntry : undefined),
    getPaybookEntryForWrite: (_s: EntityState, key: string) => (key === hashlock ? emptyEntry : undefined),
  };
  processDueHooks(
    fixture.env,
    [{
      id: `htlc-secret-ack-timeout:${hashlock}`,
      triggerAt: nowMs - 5_000,
      type: 'htlc_secret_ack_timeout',
      data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID },
    }],
    { entityId: LOCAL_ENTITY_ID, state: emptyState } as unknown as Parameters<typeof processDueHooks>[2],
    { accountChanges: new Set(), bookIntentSlot: emptySlot } as never,
  );
  expect(emptyEntry.secretAckStartedAt).toBe(nowMs + 60_000);
  expect(emptyEntry.secretAckDeadlineAt).toBe(nowMs + 60_000);
  expect(emptyAccount.status).toBe('active');

  // Boundary checks (Astra P3): timelock-1001 clamps to timelock-1000; timelock-1000 and timelock-1 advance to now+60s.
  for (const offset of [1_001, 1_000, 1]) {
    const boundaryTimelockMs = nowMs + offset;
    const expectedNext = offset > 1_000 ? boundaryTimelockMs - 1_000 : nowMs + 60_000;
    const bAccount = makeDisputeAccount(fixture, 1_700_000_000, 1_700_000_500, 5, [[hashlock, {
      lockId: hashlock,
      hashlock,
      tokenId: 1,
      amount: 100n,
      timelock: BigInt(boundaryTimelockMs),
      senderIsLeft: false,
      revealBeforeHeight: 100,
      createdHeight: 1,
      createdTimestamp: nowMs - 10_000,
    }]]);
    bAccount.status = 'active';
    delete bAccount.activeDispute;
    const bState = makeEntityState(fixture, bAccount, nowMs);
    const bEntry = { ...entry, secretAckStartedAt: nowMs - 5_000, secretAckDeadlineAt: nowMs - 1_000, revealedOnChain: false };
    (bState.paybook.entries as Map<string, unknown>).set(hashlock, bEntry);
    const bSlot = {
      getPaybookEntry: (_s: EntityState, key: string) => (key === hashlock ? bEntry : undefined),
      getPaybookEntryForWrite: (_s: EntityState, key: string) => (key === hashlock ? bEntry : undefined),
    };
    processDueHooks(
      fixture.env,
      [{
        id: `htlc-secret-ack-timeout:${hashlock}`,
        triggerAt: nowMs - 5_000,
        type: 'htlc_secret_ack_timeout',
        data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID },
      }],
      { entityId: LOCAL_ENTITY_ID, state: bState } as unknown as Parameters<typeof processDueHooks>[2],
      { accountChanges: new Set(), bookIntentSlot: bSlot } as never,
    );
    expect(bState.jBatchState?.batch.revealSecrets).toHaveLength(1);
    expect(bEntry.secretAckStartedAt).toBe(expectedNext);
    expect(bEntry.secretAckDeadlineAt).toBe(expectedNext);
    // With secret known, inbound timeout is held so earliest derived deadline matches expectedNext.
    expect(earliestDerivedDeadline(bState)).toBe(expectedNext);
  }
});

test('CE-4 (INV-W4B2-3): placeholder 0x Hanko never shadows real proof and never freezes prepareDispute', async () => {
  const realHanko = `0x${'11'.repeat(65)}`;
  const account = {
    counterpartyDisputeProofHanko: realHanko,
    counterpartyDisputeProofNonce: 3,
    counterpartyDisputeProofProposerIsLeft: false,
    counterpartyDisputeProofBodyHash: `0x${'aa'.repeat(32)}`,
    counterpartyDisputeHash: `0x${'bb'.repeat(32)}`,
    proofHeader: { fromEntity: LOCAL_ENTITY_ID, toEntity: PEER_ENTITY_ID },
    state: {
      leftEntity: LOCAL_ENTITY_ID,
      rightEntity: PEER_ENTITY_ID,
      settlementWorkspace: {
        postSettlementDisputeProof: {
          nonce: 4,
          proposerIsLeft: true,
          proofBodyHash: `0x${'cc'.repeat(32)}`,
          disputeHash: `0x${'dd'.repeat(32)}`,
          rightHanko: '0x',
        },
      },
    },
  } as unknown as AccountReplica;
  expect(resolveEffectiveCounterpartyDisputeProof(account).hanko).toBe(realHanko);
  expect(resolveEffectiveCounterpartyDisputeProof(account).nonce).toBe(3);

  const env = createEmptyEnv('wave4b2-r3-empty-hanko');
  const bareAccount = {
    status: 'active',
    activeDispute: undefined,
    counterpartyDisputeProofHanko: '0x',
    proofHeader: { fromEntity: LOCAL_ENTITY_ID, toEntity: PEER_ENTITY_ID },
    state: {
      leftEntity: LOCAL_ENTITY_ID,
      rightEntity: PEER_ENTITY_ID,
      swapOffers: new Map(),
      locks: new Map(),
      deltas: new Map(),
      pendingPulls: new Map(),
      watchSeed: ZERO_SEED,
    },
  } as unknown as AccountReplica;
  const entityState = {
    entityId: LOCAL_ENTITY_ID,
    timestamp: 1_700_000_000_000,
    accounts: new Map([[PEER_ENTITY_ID, bareAccount]]),
    config: { jurisdiction: { depositoryAddress: DEPOSITORY, chainId: CHAIN_ID } },
  } as unknown as EntityState;
  const res = await handlePrepareDispute(
    entityState,
    { type: 'prepareDispute', data: { counterpartyEntityId: PEER_ENTITY_ID } },
    env,
    [],
    true,
  );
  expect(res.newState.accounts.get(PEER_ENTITY_ID)?.status).toBe('active');
  const events = readEntityFrameEvents(res.newState);
  expect(events.some(e => e.type === 'status' && e.message.includes('Missing counterparty dispute hanko'))).toBe(true);
});
