/**
 * Counterexample & invariant tests for Wave 4B-3a R2–R4 (4/4 quorum findings closed).
 *
 * Formal Invariants (Wave 4B-3a R4–R5):
 * - I1: For an observed dispute with `selectedCounterNonce === undefined`, if the non-starter holds
 *   any proof accepted under the local certified board record (3+ rotations within 7d tracked in
 *   `todo.md` for Cycle 1/7), a finite number of wakes puts one acceptable finalization in
 *   `sentBatch`.
 * - I2: A `'stale'`/`'no_domain'` unselected counter-finalize (`sig !== '0x'`) beside a preserved
 *   initial-body exit (`sig === '0x' && finalNonce === active.initialNonce`) is retired from
 *   `draft.disputeFinalizations` (not only skipped); if no exit for that account leaves in the same
 *   broadcast, `finalizeQueued` is cleared to `false` and `dispute-deadline:<account>` is armed for
 *   `nowMs + 1`.
 * - I3: If every remaining exit for that account is not due yet, a wake exists for the earliest due
 *   time (`D + 1`).
 * - I4: While a newer proof is directly finalizable, the initial-body exit is never sent.
 *
 * Covers:
 * - R2B-1: `disputeStartsFull` reveals secret, advances both `secretAckStartedAt` and
 *   `secretAckDeadlineAt` by 1s (60s quarantined), and sets `shouldBroadcastQueuedDisputeFinalizations`.
 * - R2B-2 + Neon P1 #2 + Astra P2 #4: stale `postSettlementDisputeProof` (`N+1`) skips adoption and
 *   falls back to fresh stored `N > jNonce`; when BOTH proofs are stale, `handleDisputeStart` keeps
 *   stored nonce `N`; `storedNonce === jNonce` keeps account `active` (never freezes).
 * - R2B-5 + Grok P1 + Astra P2 #5: pre-T AND post-T counter selection skips stale `N+1` in favor of
 *   current stored `N` (keeping `'grace'` `N+1` pre-T); missing `counterDisputeHash` halts with
 *   `DISPUTE_COUNTER_FINALIZE_HASH_MISSING`.
 * - R2B-6 + Opus P1/P2 + Neon P0/P1 #3 + Astra P1 #1/#2/#3:
 *   (a) Two accounts at/after T (occupied slot): `handleJBroadcast` holds back the waiting account's
 *       initial-body exit and sends ONLY the winning `N+1` exit.
 *   (b) Expired `counterDispute` in draft/sentBatch at T: `handleJBroadcast` drops expired counter and
 *       holds back initial-body exit; end-to-end `N3 initial / N4 current / N5 stale post` via
 *       `handleScheduledWakeEntityTx` + `handleDisputeFinalize` + `handleJBroadcast` sends `N4`.
 *   (c) Direct `handleJBroadcast` at/after T before `dispute-deadline`: holds back initial-body exit
 *       while `'grace'` `N+1` is eligible, then broadcasts it once grace expires.
 *   (d) Pending `hashLadderRegistrations` deferral keeps initial-body exit intact; after grace expires,
 *       `handleJBroadcast` sends the preserved initial-body exit cleanly.
 * - R3 (Opus R2 P1/P2/P3): swap-bearing same-body proofs (`transformers.length > 0`) stay on counter/direct
 *   route pre-T; expired `'grace'` counter-finalize is skipped in favor of preserved initial-body exit;
 *   end-to-end `N3 initial / N4 current / N5 stale post` broadcasts `N4`.
 * - Astra P2 #6: missing proof fields in `processSecretAckTimeout` emit reveal + 60s backoff.
 * - R2B-7 + Opus R4 P3-3: refused `sentBatch` wake broadcasts immediately, `BoardActivated` skips 24h
 *   refresh hook on disputed account, and `RuntimeWsClient` zeroes ephemeral key on failed `sendHello`.
 */
import { createEntityFrameCandidateState } from '../../entity/state-clone';
import { expect, test } from 'bun:test';
import { Wallet, ethers } from 'ethers';
import { createEmptyEnv } from '../../runtime';
import { deriveSignerAddressSync, registerSignerKey } from '../../account/crypto';
import { deriveEncryptionKeyPair } from '../../protocol/crypto/p2p-crypto';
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
import { initCrontab, scheduleHook } from '../../entity/scheduler';
import { processDisputeDeadlineHook } from '../../entity/scheduler/dispute-deadline-hook';
import { earliestDerivedDeadline } from '../../entity/scheduler/derived-deadlines';
import { processDueHooks } from '../../entity/scheduler/due-hooks';
import { createDueHookPlan } from '../../entity/scheduler/due-hook-types';
import { handlePrepareDispute, handleDisputeStart, handleDisputeFinalize } from '../../entity/tx/handlers/dispute';
import {
  resolveUsableCounterpartyDisputeProof,
} from '../../entity/tx/handlers/dispute/start-hanko';
import {
  canSupersedeInitialBodyExitWithDirectFinalize,
  selectFinalProof,
  verifyCounterProofIdentity,
} from '../../entity/tx/handlers/dispute/finalize-proof';
import { handleJBroadcast } from '../../entity/tx/handlers/j-batch/j-broadcast';
import { handleJAbortSentBatch } from '../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleScheduledWakeEntityTx } from '../../entity/tx/handlers/system/scheduled-wake';
import { RuntimeWsClient } from '../../node/network/p2p/ws-client';
import { directRuntimeWsAudience } from '../../node/network/p2p/ws-protocol';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../entity/state/persistent-account-map';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import { toEntityId } from '../../protocol/identity';
import { makeAccount, makeState } from '../helpers/cross-j';
import type { AccountReplica, HtlcLock } from '../../types/account';
import type { EntityState } from '../../entity/types';

const CHAIN_ID = 31337;
const DEPOSITORY = `0x${'33'.repeat(20)}`;
const ENTITY_REGISTRY = `0x${'44'.repeat(20)}`;
const CLAUSE_EVALUATOR = `0x${'55'.repeat(20)}`;
const ACCOUNT_CONTRACT = `0x${'66'.repeat(20)}`;
const LOCAL_ENTITY_ID = `0x${'11'.repeat(32)}`;
const PEER_ENTITY_ID = `0x${'22'.repeat(32)}`;
const PEER_B_ENTITY_ID = `0x${'23'.repeat(32)}`;
const ZERO_SEED = `0x${'00'.repeat(32)}`;

const makeFixture = (graceUntilSec: number, rotated: boolean, peerIds: string[] = [PEER_ENTITY_ID]) => {
  const env = createEmptyEnv('wave4b3a-r2b-fixture');
  env.quietRuntimeLogs = true;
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
  const boardHashFor = (wallet: Wallet) => hashHankoBoardClaim({
    entityId: ethers.ZeroHash,
    members: [{ entityId: ethers.zeroPadValue(wallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const oldBoardHash = boardHashFor(oldWallet);
  const newBoardHash = boardHashFor(newWallet);
  const jurisdiction = {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
    entityRegistryAddress: ENTITY_REGISTRY,
  };
  let certifiedBoardState = undefined;
  let blockNumber = 1;
  const push = (event: Parameters<typeof applyCertifiedBoardRegistryEvent>[3]) => {
    const applied = applyCertifiedBoardRegistryEvent(
      certifiedBoardState,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      event,
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    certifiedBoardState = applied.state;
  };
  push({
    type: 'FoundationBootstrapped',
    data: { boardHash: oldBoardHash },
    blockNumber: blockNumber++,
    blockHash: `0x${'a1'.repeat(32)}`,
    transactionHash: `0x${'b1'.repeat(32)}`,
    logIndex: 0,
  });
  for (const peerId of peerIds) {
    push({
      type: 'EntityRegistered',
      data: { entityId: peerId, entityNumber: BigInt(peerId).toString(), boardHash: oldBoardHash },
      blockNumber: blockNumber++,
      blockHash: `0x${'a2'.repeat(32)}`,
      transactionHash: `0x${'b2'.repeat(32)}`,
      logIndex: 0,
    });
    if (rotated) {
      push({
        type: 'BoardActivated',
        data: {
          entityId: peerId,
          newBoardHash,
          previousBoardHash: oldBoardHash,
          previousBoardValidUntil: String(graceUntilSec),
          boardEpoch: '1',
        },
        blockNumber: blockNumber++,
        blockHash: `0x${'a3'.repeat(32)}`,
        transactionHash: `0x${'b3'.repeat(32)}`,
        logIndex: 0,
      });
    }
  }
  return { env, oldWallet, newWallet, localWallet, oldBoardHash, newBoardHash, certifiedBoardState };
};

const signPeerDispute = (
  wallet: Wallet,
  account: AccountReplica,
  bodyHash: string,
  nonce: number,
  peerId = PEER_ENTITY_ID,
  proposerIsLeft = false,
) => {
  const disputeHash = createDisputeProofHashWithNonce(
    account.state,
    bodyHash,
    { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY },
    nonce,
    proposerIsLeft,
  );
  const hanko = buildBoardQuorumHanko({
    entityId: peerId,
    hash: disputeHash,
    validators: [wallet.address.toLowerCase()],
    shares: { [wallet.address.toLowerCase()]: 1n },
    threshold: 1n,
    privateKeysByAddress: new Map([[wallet.address, wallet.privateKey]]),
  });
  return { disputeHash, hanko };
};

const makeBaseAccount = (peerId = PEER_ENTITY_ID, locks?: Iterable<readonly [string, HtlcLock]>): AccountReplica => {
  const account = makeAccount(LOCAL_ENTITY_ID, peerId, {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
  });
  account.state.watchSeed = ZERO_SEED;
  account.state.disputeConfig = { leftResponseSeconds: 60, rightResponseSeconds: 60 };
  if (locks) account.state.locks = PersistentAccountStateMap.fromEntries('locks', locks);
  account.status = 'active';
  account.currentHeight = 4;
  account.proofHeader = { fromEntity: LOCAL_ENTITY_ID, toEntity: peerId, nextProofNonce: 6 };
  return account;
};

const makeInitialBody = (fixture: ReturnType<typeof makeFixture>, peerId = PEER_ENTITY_ID) => {
  const staleBodyAccount = makeAccount(LOCAL_ENTITY_ID, peerId, {
    chainId: CHAIN_ID,
    depositoryAddress: DEPOSITORY,
  });
  staleBodyAccount.state.watchSeed = ZERO_SEED;
  staleBodyAccount.state.disputeConfig = { leftResponseSeconds: 60, rightResponseSeconds: 60 };
  const baseDelta = staleBodyAccount.state.deltas.get(1)!;
  staleBodyAccount.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, { ...baseDelta, offdelta: 1n }]]);
  return buildAccountProofBodyFromJurisdictions(fixture.env.state, staleBodyAccount);
};

const makeEntityState = (
  fixture: ReturnType<typeof makeFixture>,
  accounts: Record<string, AccountReplica> | AccountReplica,
  timestampMs: number,
): EntityState => {
  const entries = accounts instanceof Object && 'state' in accounts
    ? [[toEntityId(PEER_ENTITY_ID), accounts as AccountReplica] as const]
    : Object.entries(accounts).map(([id, acc]) => [toEntityId(id), acc] as const);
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
  state.crontabState = initCrontab();
  state.leaderState = { view: 0, activeValidatorId: fixture.localWallet.address.toLowerCase(), changedAtHeight: 0 };
  state.paybook = { entries: new Map(), feesEarned: 0n } as never;
  state.accounts = new EntityAccountCandidateMap(
    PersistentEntityAccountMap.fromEntries(entries, LOCAL_ENTITY_ID, computeEntityAccountValueHash),
  );
  return state;
};

test('R2B-1 + Astra P2 #6: disputeStartsFull and missing-proof ACK timeout reveal secret and back off cleanly', () => {
  const nowMs = 1_700_000_100_000;
  const timelockMs = nowMs + 120_000;
  const hashlock = `0x${'ab'.repeat(32)}`;
  const secret = `0x${'cd'.repeat(32)}`;
  const fixture = makeFixture(Math.floor(nowMs / 1000) + 600, false);
  const lock: HtlcLock = {
    lockId: hashlock,
    hashlock,
    tokenId: 1,
    amount: 100n,
    timelock: BigInt(timelockMs),
    senderIsLeft: false,
    revealBeforeHeight: 100,
    createdHeight: 1,
    createdTimestamp: nowMs - 10_000,
  };
  const account = makeBaseAccount(PEER_ENTITY_ID, [[hashlock, lock]]);
  const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
  const signed = signPeerDispute(fixture.oldWallet, account, proof.proofBodyHash, 4);
  account.counterpartyDisputeProofHanko = signed.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = signed.disputeHash;

  const state = makeEntityState(fixture, account, nowMs);
  state.jBatchState!.batch.disputeStarts = Array.from(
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
    [{ id: `htlc-secret-ack:${hashlock}`, triggerAt: nowMs - 5_000, type: 'htlc_secret_ack_timeout', data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID } }],
    replica,
    { accountChanges: new Set(), bookIntentSlot } as never,
  );
  expect(state.jBatchState!.batch.revealSecrets).toHaveLength(1);
  expect(outputs.some(o => o.entityTxs.some(tx => tx.type === 'j_broadcast'))).toBe(true);
  expect(entry.secretAckStartedAt).toBe(nowMs + 1_000);
  expect(entry.secretAckDeadlineAt).toBe(nowMs + 1_000);
  expect(earliestDerivedDeadline(state)).toBe(nowMs + 1_000);

  // Quarantined sentBatch backs off to 60s and still requests broadcast when already revealed (Neon P3 #4).
  entry.revealedOnChain = true;
  entry.secretAckStartedAt = nowMs - 5_000;
  entry.secretAckDeadlineAt = nowMs - 1_000;
  state.jBatchState!.sentBatch = {
    batch: initJBatch().batch, batchHash: ZERO_SEED, encodedBatch: '0x', entityNonce: 1,
    firstSubmittedAt: nowMs - 1_000, lastSubmittedAt: nowMs - 1_000, submitAttempts: 1,
    terminalFailure: { code: 'REVERTED', message: 'test', failedAt: nowMs },
  } as never;
  const qOutputs = processDueHooks(
    fixture.env,
    [{ id: `htlc-secret-ack:${hashlock}`, triggerAt: nowMs - 5_000, type: 'htlc_secret_ack_timeout', data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID } }],
    replica,
    { accountChanges: new Set(), bookIntentSlot } as never,
  );
  expect(entry.secretAckStartedAt).toBe(nowMs + 60_000);
  expect(entry.secretAckDeadlineAt).toBe(nowMs + 60_000);
  expect(qOutputs.some(o => o.entityTxs.some(tx => tx.type === 'j_broadcast'))).toBe(true);

  // Astra P2 #6: account with ALL proof fields absent emits reveal + 60s backoff (no -1000ms livelock).
  const bareAccount = makeBaseAccount(PEER_ENTITY_ID, [[hashlock, lock]]);
  const bareState = makeEntityState(fixture, bareAccount, nowMs);
  const bareEntry = { ...entry, revealedOnChain: false, secretAckStartedAt: nowMs - 5_000, secretAckDeadlineAt: nowMs - 1_000 };
  (bareState.paybook.entries as Map<string, unknown>).set(hashlock, bareEntry);
  const bareSlot = {
    getPaybookEntry: (_s: EntityState, key: string) => (key === hashlock ? bareEntry : undefined),
    getPaybookEntryForWrite: (_s: EntityState, key: string) => (key === hashlock ? bareEntry : undefined),
  };
  const bareOutputs = processDueHooks(
    fixture.env,
    [{ id: `htlc-secret-ack:${hashlock}`, triggerAt: nowMs - 5_000, type: 'htlc_secret_ack_timeout', data: { hashlock, counterpartyEntityId: PEER_ENTITY_ID } }],
    { entityId: LOCAL_ENTITY_ID, state: bareState } as unknown as Parameters<typeof processDueHooks>[2],
    { accountChanges: new Set(), bookIntentSlot: bareSlot } as never,
  );
  expect(bareState.jBatchState!.batch.revealSecrets).toHaveLength(1);
  expect(bareOutputs.some(o => o.entityTxs.some(tx => tx.type === 'j_broadcast'))).toBe(true);
  expect(bareEntry.secretAckStartedAt).toBe(nowMs + 60_000);
  expect(bareEntry.secretAckDeadlineAt).toBe(nowMs + 60_000);
});

test('R2B-2 + Neon P1 #2 + Astra P2 #4: stale post selects fresh stored proof, no stale adoption when both stale, and strict jNonce gate', async () => {
  const nowSec = 1_700_000_700;
  const fixture = makeFixture(nowSec - 10, true);
  const account = makeBaseAccount();
  account.state.jNonce = 3;
  const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
  const freshStored = signPeerDispute(fixture.newWallet, account, proof.proofBodyHash, 4);
  const stalePost = signPeerDispute(fixture.oldWallet, account, proof.proofBodyHash, 5);
  account.counterpartyDisputeProofHanko = freshStored.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = freshStored.disputeHash;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: { nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash, disputeHash: stalePost.disputeHash, rightHanko: stalePost.hanko },
  } as never;

  const prepared = await handlePrepareDispute(makeEntityState(fixture, account, nowSec * 1000), { type: 'prepareDispute', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env, { storageChanges: [] });
  expect(prepared.newState.jBatchState?.batch.disputeStarts[0]?.nonce).toBe(4);
  expect(prepared.newState.jBatchState?.batch.disputeStarts[0]?.sig).toBe(freshStored.hanko);

  // Neon P1 #2: when BOTH stored (N=4) and post (N=5) are stale, handleDisputeStart MUST NOT overwrite stored nonce to 5.
  const bothStale = makeBaseAccount();
  bothStale.status = 'dispute_preparing';
  bothStale.disputePrepare = { startedAt: nowSec * 1000, readyAfter: nowSec * 1000, reason: 'test' };
  bothStale.state.jNonce = 3;
  const staleStored = signPeerDispute(fixture.oldWallet, bothStale, proof.proofBodyHash, 4);
  bothStale.counterpartyDisputeProofHanko = staleStored.hanko;
  bothStale.counterpartyDisputeProofNonce = 4;
  bothStale.counterpartyDisputeProofProposerIsLeft = false;
  bothStale.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  bothStale.counterpartyDisputeHash = staleStored.disputeHash;
  bothStale.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: { nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash, disputeHash: stalePost.disputeHash, rightHanko: stalePost.hanko },
  } as never;
  const bothRes = await handleDisputeStart(makeEntityState(fixture, bothStale, nowSec * 1000), { type: 'disputeStart', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env, { storageChanges: [] });
  expect(bothRes.newState.accounts.get(PEER_ENTITY_ID)?.counterpartyDisputeProofNonce).toBe(4);

  // Astra P2 #4: valid Hanko with storedNonce === jNonce MUST return usable: false and keep account active.
  const equalNonce = makeBaseAccount();
  equalNonce.state.jNonce = 4;
  equalNonce.counterpartyDisputeProofHanko = freshStored.hanko;
  equalNonce.counterpartyDisputeProofNonce = 4;
  equalNonce.counterpartyDisputeProofProposerIsLeft = false;
  equalNonce.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  equalNonce.counterpartyDisputeHash = freshStored.disputeHash;
  const eqState = makeEntityState(fixture, equalNonce, nowSec * 1000);
  expect(resolveUsableCounterpartyDisputeProof(eqState, equalNonce, PEER_ENTITY_ID, fixture.env).usable).toBe(false);
  const eqPrepared = await handlePrepareDispute(eqState, { type: 'prepareDispute', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env, { storageChanges: [] });
  expect(eqPrepared.newState.accounts.get(PEER_ENTITY_ID)?.status).toBe('active');
});

test('R2B-5 + Grok P1 + Astra P2 #5: pre-T and post-T skip stale N+1 for fresh N; missing disputeHash halts', () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  // Pre-T with grace expired at startSec+60, while stored N=4 is current and post N=5 is stale.
  const fixtureStale = makeFixture(startSec + 5, true);
  const account = makeBaseAccount();
  account.status = 'disputed';
  const proof = buildAccountProofBodyFromJurisdictions(fixtureStale.env.state, account);
  const freshStored = signPeerDispute(fixtureStale.newWallet, account, proof.proofBodyHash, 4);
  const stalePost = signPeerDispute(fixtureStale.oldWallet, account, proof.proofBodyHash, 5);
  account.counterpartyDisputeProofHanko = freshStored.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = freshStored.disputeHash;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: { nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash, disputeHash: stalePost.disputeHash, rightHanko: stalePost.hanko },
  } as never;
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: `0x${'dd'.repeat(32)}`, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };
  // Grok P1: before T, stale post N=5 is skipped for current stored N=4.
  const preTState = makeEntityState(fixtureStale, account, (startSec + 10) * 1000);
  const preT = selectFinalProof(preTState, account, PEER_ENTITY_ID, fixtureStale.env);
  expect(preT?.finalNonce).toBe(4);
  expect(preT?.counterDisputeHash).toBe(freshStored.disputeHash);
  expect(() => verifyCounterProofIdentity(preTState, account, PEER_ENTITY_ID, preT!)).not.toThrow();

  // Unexpired grace N=5 before T IS still selected over stored N=4.
  const fixtureGrace = makeFixture(startSec + 60, true);
  const graceBeforeTState = makeEntityState(fixtureGrace, account, (startSec + 10) * 1000);
  const graceBeforeT = selectFinalProof(graceBeforeTState, account, PEER_ENTITY_ID, fixtureGrace.env);
  expect(graceBeforeT?.finalNonce).toBe(5);
  expect(graceBeforeT?.counterDisputeHash).toBe(stalePost.disputeHash);
  expect(() => verifyCounterProofIdentity(graceBeforeTState, account, PEER_ENTITY_ID, graceBeforeT!)).not.toThrow();

  // At/after T when grace expired: falls back to current stored N=4.
  const afterTState = makeEntityState(fixtureGrace, account, (timeoutSec + 1) * 1000);
  const afterT = selectFinalProof(afterTState, account, PEER_ENTITY_ID, fixtureGrace.env);
  expect(afterT?.finalNonce).toBe(4);

  // Astra P2 #5 / Grok P2: missing counterDisputeHash halts loudly.
  expect(() =>
    verifyCounterProofIdentity(afterTState, account, PEER_ENTITY_ID, { ...afterT!, counterDisputeHash: undefined }),
  ).toThrow('DISPUTE_COUNTER_FINALIZE_HASH_MISSING');
});

test('R2B-6 (Opus A/B/P2, Neon P0/P1 #3, Astra P1 #1/#2/#3): j_broadcast holds back initial-body exit and atomic replace survives reveal deferral', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 10;
  const fixture = makeFixture(graceUntilSec, true, [PEER_ENTITY_ID, PEER_B_ENTITY_ID]);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  // Build two accounts A and B, both holding reveal-free grace N=5 beating initial N=4.
  const makeDisputed = (peerId: string) => {
    const acc = makeBaseAccount(peerId);
    const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, acc);
    const graceN5 = signPeerDispute(fixture.oldWallet, acc, proof.proofBodyHash, 5, peerId);
    const init = makeInitialBody(fixture, peerId);
    acc.counterpartyDisputeProofHanko = graceN5.hanko;
    acc.counterpartyDisputeProofNonce = 5;
    acc.counterpartyDisputeProofProposerIsLeft = false;
    acc.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    acc.counterpartyDisputeHash = graceN5.disputeHash;
    acc.status = 'disputed';
    acc.activeDispute = {
      startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce: 4, initialProposerIsLeft: false,
      disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
      observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
    };
    return { acc, init, graceN5 };
  };
  const a = makeDisputed(PEER_ENTITY_ID);
  const b = makeDisputed(PEER_B_ENTITY_ID);
  const state = makeEntityState(fixture, { [PEER_ENTITY_ID]: a.acc, [PEER_B_ENTITY_ID]: b.acc }, (timeoutSec + 1) * 1000);
  // Queue both initial-body reserve exits in draft (A first, B second).
  for (const [peerId, item] of [[PEER_ENTITY_ID, a], [PEER_B_ENTITY_ID, b]] as const) {
    state.jBatchState!.batch.disputeFinalizations.push({
      counterentity: peerId, initialNonce: 4, finalNonce: 4, proposerIsLeft: false,
      initialProofbodyHash: item.init.proofBodyHash, finalProofbody: item.init.proofBodyStruct,
      starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
      submitNotBeforeTimestamp: timeoutSec,
    });
  }
  // Neon P0 Trigger 1: direct handleJBroadcast BEFORE dispute-deadline MUST hold back both reserve exits.
  const held = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(held.jOutputs ?? []).toHaveLength(0);

  // Opus A / Astra P1 #2: both hooks fire in one wake; B claims the single slot, A's reserve stays in draft
  // ahead of B's N=5, and handleJBroadcast MUST send ONLY B's N=5 (NEVER A's initial N=4).
  const wakeState = makeEntityState(fixture, { [PEER_ENTITY_ID]: a.acc, [PEER_B_ENTITY_ID]: b.acc }, (timeoutSec + 1) * 1000);
  wakeState.jBatchState!.batch.disputeFinalizations = [...state.jBatchState!.batch.disputeFinalizations];
  const hookA = `dispute-deadline:${PEER_ENTITY_ID}`;
  const hookB = `dispute-deadline:${PEER_B_ENTITY_ID}`;
  scheduleHook(wakeState.crontabState!, { id: hookA, triggerAt: wakeState.timestamp, type: 'dispute_deadline', data: { accountId: PEER_ENTITY_ID } });
  scheduleHook(wakeState.crontabState!, { id: hookB, triggerAt: wakeState.timestamp, type: 'dispute_deadline', data: { accountId: PEER_B_ENTITY_ID } });
  // Opus B / Astra P1 #1: also put an EXPIRED counterDispute for A in draft!
  wakeState.jBatchState!.batch.counterDisputes.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 4, initialProofbodyHash: a.init.proofBodyHash,
    counterNonce: 5, proposerIsLeft: false, counterProofbody: buildAccountProofBodyFromJurisdictions(fixture.env.state, a.acc).proofBodyStruct,
    sig: a.graceN5.hanko,
  });
  const wake = await handleScheduledWakeEntityTx(wakeState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: wakeState.timestamp,
      jobs: [{ kind: 'hook', id: hookA, dueAt: wakeState.timestamp }, { kind: 'hook', id: hookB, dueAt: wakeState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  // Apply the approved disputeFinalize(A) and then broadcast: MUST send A's N=5, NOT B's N=4!
  const finTx = (wake.approvedEntityTxs ?? []).find(tx => tx.type === 'disputeFinalize');
  expect(finTx).toBeDefined();
  const finalized = await handleDisputeFinalize(wake.newState, finTx as never, fixture.env);
  const broadcast = await handleJBroadcast(createEntityFrameCandidateState(finalized.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  const sent = broadcast.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(sent).toHaveLength(1);
  expect(sent[0]?.finalNonce).toBe(5);

  // Opus P2 / Neon P1 #3 / Astra P1 #3: pending hashLadderRegistrations defers WITHOUT deleting reserve exit;
  // once grace expires, handleJBroadcast sends the preserved initial-body exit cleanly.
  const deferState = makeEntityState(fixture, a.acc, (timeoutSec + 1) * 1000);
  deferState.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 4, finalNonce: 4, proposerIsLeft: false,
    initialProofbodyHash: a.init.proofBodyHash, finalProofbody: a.init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  deferState.jBatchState!.batch.hashLadderRegistrations.push({} as never);
  const deferredFin = await handleDisputeFinalize(deferState, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env);
  expect(deferredFin.newState.jBatchState?.batch.disputeFinalizations).toHaveLength(1);
  expect(deferredFin.newState.jBatchState?.batch.disputeFinalizations[0]?.finalNonce).toBe(4);
  // Clear pending registration and expire grace -> reserve exit N=4 MUST now broadcast cleanly!
  deferredFin.newState.jBatchState!.batch.hashLadderRegistrations = [];
  deferredFin.newState.timestamp = (graceUntilSec + 1) * 1000;
  const reserveSent = await handleJBroadcast(createEntityFrameCandidateState(deferredFin.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(reserveSent.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(4);
  expect(reserveSent.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.sig).toBe('0x');
});

test('R2B-7 & Opus R4 P3-3: scheduled wake broadcasts refused sentBatch, BoardActivated skips refresh hook on disputed account, and ws-client zeroes ephemeral key on failed sendHello', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const fixture = makeFixture(startSec + 600, false);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const account = makeBaseAccount();
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: `0x${'dd'.repeat(32)}`, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };
  const state = makeEntityState(fixture, account, (timeoutSec + 10) * 1000);
  const refusedBatch = initJBatch().batch;
  refusedBatch.counterDisputes.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, initialProofbodyHash: `0x${'dd'.repeat(32)}`,
    counterNonce: 4, proposerIsLeft: false, counterProofbody: buildAccountProofBodyFromJurisdictions(fixture.env.state, account).proofBodyStruct, sig: '0x01',
  });
  state.jBatchState!.sentBatch = {
    batch: refusedBatch, batchHash: ZERO_SEED, encodedBatch: '0x', entityNonce: 1,
    firstSubmittedAt: state.timestamp - 1_000, lastSubmittedAt: state.timestamp - 1_000, submitAttempts: 1,
  };
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  scheduleHook(state.crontabState!, { id: hookId, triggerAt: state.timestamp, type: 'dispute_deadline', data: { accountId: PEER_ENTITY_ID } });
  const wake = await handleScheduledWakeEntityTx(state, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: state.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: state.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  expect((wake.approvedEntityTxs ?? []).some(tx => tx.type === 'j_broadcast')).toBe(true);

  const boardState = makeEntityState(fixture, account, (startSec + 10) * 1000);
  const boardApplied = await applyJEventRange(boardState, {
    from: localSigner, jurisdictionRef: boardState.config.jurisdiction!.name, observedAt: boardState.timestamp,
    blockNumber: 3, blockHash: `0x${'a3'.repeat(32)}`, transactionHash: `0x${'b3'.repeat(32)}`,
    event: {
      type: 'BoardActivated',
      data: { entityId: PEER_ENTITY_ID, newBoardHash: fixture.newBoardHash, previousBoardHash: fixture.oldBoardHash,
        previousBoardValidUntil: String(startSec + 600), boardEpoch: '1', encodedBoard: '0x' },
    } as never,
  }, fixture.env);
  const hookIds = [...boardApplied.newState.crontabState!.hooks.keys()];
  expect(hookIds).toContain(`dispute-deadline:${PEER_ENTITY_ID}`);
  expect(hookIds.some(id => id.startsWith('counterparty-board-hanko-refresh:'))).toBe(false);

  const seed = 'wave4b3a-ws-ephemeral-zero';
  const serverId = deriveSignerAddressSync('wave4b3a-ws-server', '1').toLowerCase();
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const audience = directRuntimeWsAudience(serverId);
  const captured: Uint8Array[] = [];
  const origFill = Uint8Array.prototype.fill;
  const client = new RuntimeWsClient({
    url: 'ws://127.0.0.1:1/ws', runtimeId, helloAudience: audience, signerId: '1', seed,
    encryptionKeyPair: deriveEncryptionKeyPair(seed),
    getTargetEncryptionKey: () => deriveEncryptionKeyPair('wave4b3a-ws-server').publicKey,
    onError: () => {},
  });
  const internal = client as unknown as {
    ws: { close(): void };
    sendRaw: () => boolean;
    sendHello: (msg: { challenge: string; audience: string }) => boolean;
  };
  internal.ws = { close: () => {} };
  internal.sendRaw = () => false;
  Uint8Array.prototype.fill = function (this: Uint8Array, value: number, start?: number, end?: number) {
    if (this.length === 32 && value === 0 && start === undefined && end === undefined) captured.push(this);
    return origFill.call(this, value, start, end);
  };
  try {
    expect(internal.sendHello({ challenge: '0x' + 'aa'.repeat(32), audience })).toBe(false);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[captured.length - 1]!.every(b => b === 0)).toBe(true);
    captured.length = 0;
    internal.sendRaw = () => { throw new Error('SEND_THROW'); };
    expect(internal.sendHello({ challenge: '0x' + 'bb'.repeat(32), audience })).toBe(false);
    expect(captured.length).toBeGreaterThanOrEqual(1);
    expect(captured[captured.length - 1]!.every(b => b === 0)).toBe(true);
  } finally {
    Uint8Array.prototype.fill = origFill;
  }
});

test('R3 (Opus R2 P1): swap-bearing same-body proof routes via direct finalize (current) or counterDispute (grace) before T', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 60;
  const makeSwapAccount = (fixture: ReturnType<typeof makeFixture>, useNewSigner: boolean) => {
    const account = makeBaseAccount(PEER_ENTITY_ID);
    const delta1 = account.state.deltas.get(1)!;
    account.state.deltas = account.state.deltas
      .updated(1, { ...delta1, collateral: 100n, rightHold: 50n })
      .updated(2, { tokenId: 2, collateral: 100n, ondelta: 100n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n });
    account.state.swapOffers = PersistentAccountStateMap.fromEntries('swapOffers', [['order-1', {
      offerId: 'order-1', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 50n,
      wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 60n,
      maxFee: 0n, minNetReceive: 0n, priceTicks: 12_000n, makerIsLeft: false, createdHeight: 1,
    }]]);
    const body = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
    expect(body.proofBodyStruct.transformers.length).toBeGreaterThan(0);
    const signed = signPeerDispute(
      useNewSigner ? fixture.newWallet : fixture.oldWallet,
      account,
      body.proofBodyHash,
      5,
    );
    account.counterpartyDisputeProofHanko = signed.hanko;
    account.counterpartyDisputeProofNonce = 5;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = body.proofBodyHash;
    account.counterpartyDisputeHash = signed.disputeHash;
    account.status = 'disputed';
    account.activeDispute = {
      startedByLeft: false, initialProofbodyHash: body.proofBodyHash, initialNonce: 4, initialProposerIsLeft: false,
      disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
      observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
    };
    return { account, body, signed };
  };

  // Current signer before T: eligible for immediate 1-tx finalize (same body WITH swap transformer).
  const currentFixture = makeFixture(graceUntilSec, true);
  const current = makeSwapAccount(currentFixture, true);
  const currentState = makeEntityState(currentFixture, current.account, (startSec + 10) * 1000);
  expect(
    canSupersedeInitialBodyExitWithDirectFinalize(currentFixture.env, currentState, current.account, PEER_ENTITY_ID, startSec + 10),
  ).toBe(true);
  const currentFin = await handleDisputeFinalize(currentState, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, currentFixture.env);
  expect(currentFin.newState.jBatchState?.batch.disputeFinalizations).toHaveLength(1);
  expect(currentFin.newState.jBatchState?.batch.disputeFinalizations[0]?.finalNonce).toBe(5);

  // Grace signer before T: NOT direct-finalizable; deadline hook MUST queue counterDispute before T.
  const graceFixture = makeFixture(graceUntilSec, true);
  const grace = makeSwapAccount(graceFixture, false);
  const graceState = makeEntityState(graceFixture, grace.account, (startSec + 10) * 1000);
  expect(
    canSupersedeInitialBodyExitWithDirectFinalize(graceFixture.env, graceState, grace.account, PEER_ENTITY_ID, startSec + 10),
  ).toBe(false);
  const hook = {
    id: `dispute-deadline:${PEER_ENTITY_ID}`,
    triggerAt: graceState.timestamp,
    type: 'dispute_deadline' as const,
    data: { accountId: PEER_ENTITY_ID },
  };
  const plan = createDueHookPlan();
  processDisputeDeadlineHook(
    graceFixture.env,
    hook,
    { entityId: LOCAL_ENTITY_ID, state: graceState } as unknown as Parameters<typeof processDisputeDeadlineHook>[2],
    { accountChanges: new Set(), namedHooks: new Set([hook.id]) } as never,
    10,
    plan,
  );
  expect(graceState.jBatchState?.batch.counterDisputes).toHaveLength(1);
  expect(graceState.jBatchState?.batch.counterDisputes[0]?.counterNonce).toBe(5);
  expect(plan.shouldBroadcastQueuedDisputeFinalizations).toBe(true);
});

test('R3 (Opus R2 P2): expired grace counter-finalize is skipped so handleJBroadcast sends preserved initial-body exit', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 10;
  const fixture = makeFixture(graceUntilSec, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const account = makeBaseAccount(PEER_ENTITY_ID);
  const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
  const graceN5 = signPeerDispute(fixture.oldWallet, account, proof.proofBodyHash, 5);
  const init = makeInitialBody(fixture);
  account.counterpartyDisputeProofHanko = graceN5.hanko;
  account.counterpartyDisputeProofNonce = 5;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = graceN5.disputeHash;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce: 4, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };

  // Seed initial-body exit N=4 (sig='0x'), then queue grace N=5 while grace is live.
  const state = makeEntityState(fixture, account, (timeoutSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 4, finalNonce: 4, proposerIsLeft: false,
    initialProofbodyHash: init.proofBodyHash, finalProofbody: init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const fin = await handleDisputeFinalize(state, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env);
  const exits = fin.newState.jBatchState?.batch.disputeFinalizations ?? [];
  expect(exits).toHaveLength(2);
  expect(exits.map(e => e.finalNonce)).toEqual([4, 5]);

  // Simulate grace expiring between broadcast and inclusion (even if stale N=5 sits ahead of N=4).
  fin.newState.timestamp = (graceUntilSec + 1) * 1000;
  fin.newState.jBatchState!.batch.disputeFinalizations = [exits[1]!, exits[0]!];
  const broadcast = await handleJBroadcast(createEntityFrameCandidateState(fin.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  const sent = broadcast.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(sent).toHaveLength(1);
  expect(sent[0]?.finalNonce).toBe(4);
  expect(sent[0]?.sig).toBe('0x');
  // T5 (I2): stale N=5 is retired from draft, finalizeQueued stays true, and no +1ms hook is armed.
  expect(broadcast.newState.jBatchState?.batch.disputeFinalizations ?? []).toHaveLength(0);
  expect(broadcast.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(true);
  expect(broadcast.newState.crontabState?.hooks.get(`dispute-deadline:${PEER_ENTITY_ID}`)).toBeUndefined();
});

test('R3 (Opus R2 P3): end-to-end N3 initial / N4 current / N5 stale post via scheduled wake + finalize + broadcast sends N4', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const fixture = makeFixture(startSec + 5, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const account = makeBaseAccount(PEER_ENTITY_ID);
  const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
  const init = makeInitialBody(fixture);
  const freshStored = signPeerDispute(fixture.newWallet, account, proof.proofBodyHash, 4);
  const stalePost = signPeerDispute(fixture.oldWallet, account, proof.proofBodyHash, 5);
  account.counterpartyDisputeProofHanko = freshStored.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = freshStored.disputeHash;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: {
      nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash,
      disputeHash: stalePost.disputeHash, rightHanko: stalePost.hanko,
    },
  } as never;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };

  const state = makeEntityState(fixture, account, (timeoutSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
    initialProofbodyHash: init.proofBodyHash, finalProofbody: init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  scheduleHook(state.crontabState!, {
    id: hookId, triggerAt: state.timestamp, type: 'dispute_deadline', data: { accountId: PEER_ENTITY_ID },
  });
  const wake = await handleScheduledWakeEntityTx(state, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: state.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: state.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  const finTx = (wake.approvedEntityTxs ?? []).find(tx => tx.type === 'disputeFinalize');
  expect(finTx).toBeDefined();
  const finalized = await handleDisputeFinalize(wake.newState, finTx as never, fixture.env);
  const broadcast = await handleJBroadcast(createEntityFrameCandidateState(finalized.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  const sent = broadcast.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(sent).toHaveLength(1);
  expect(sent[0]?.finalNonce).toBe(4);
  expect(sent[0]?.sig).toBe(freshStored.hanko);
});

const makeN3N4N5GraceFixture = (graceUntilSec: number, timeoutSec: number, startSec: number) => {
  const fixture = makeFixture(graceUntilSec, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));
  const account = makeBaseAccount(PEER_ENTITY_ID);
  const proof = buildAccountProofBodyFromJurisdictions(fixture.env.state, account);
  const init = makeInitialBody(fixture);
  const freshStored = signPeerDispute(fixture.newWallet, account, proof.proofBodyHash, 4);
  const gracePost = signPeerDispute(fixture.oldWallet, account, proof.proofBodyHash, 5);
  account.counterpartyDisputeProofHanko = freshStored.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = freshStored.disputeHash;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: {
      nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash,
      disputeHash: gracePost.disputeHash, rightHanko: gracePost.hanko,
    },
  } as never;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };
  return { fixture, localSigner, account, init, freshStored, gracePost };
};

test('R4 T1 (I1/I2/I4): N3 initial / N4 current / N5 grace-then-expired recovers via abort + retire + wake to send N4', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 10;
  const { fixture, localSigner, account, init, freshStored, gracePost } =
    makeN3N4N5GraceFixture(graceUntilSec, timeoutSec, startSec);

  const state = makeEntityState(fixture, account, (timeoutSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
    initialProofbodyHash: init.proofBodyHash, finalProofbody: init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });

  // Queue grace N=5 beside preserved N=3, then broadcast N=5.
  const fin = await handleDisputeFinalize(state, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env);
  expect((fin.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3, 5]);
  const firstSend = await handleJBroadcast(createEntityFrameCandidateState(fin.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(firstSend.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(5);
  expect(firstSend.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.sig).toBe(gracePost.hanko);
  expect((firstSend.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);

  // Grace expires -> abort requeues N=5 beside N=3.
  firstSend.newState.timestamp = (graceUntilSec + 1) * 1000;
  const aborted = await handleJAbortSentBatch(firstSend.newState, { type: 'j_abort_sent_batch', data: { reason: 'grace-expired', requeueToCurrent: true } }, fixture.env);
  expect((aborted.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3, 5]);

  // Broadcast retires stale N=5, clears finalizeQueued, holds back N=3 (I4), and arms +1ms wake (I2).
  const retired = await handleJBroadcast(createEntityFrameCandidateState(aborted.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(retired.jOutputs ?? []).toHaveLength(0);
  expect((retired.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  expect(retired.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(false);
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  const armed = retired.newState.crontabState?.hooks.get(hookId);
  expect(armed?.triggerAt).toBe(retired.newState.timestamp + 1);

  // Repeating broadcast at same timestamp does not loop or send N=3.
  const repeat = await handleJBroadcast(createEntityFrameCandidateState(retired.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(repeat.jOutputs ?? []).toHaveLength(0);
  expect((repeat.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);

  // Wake at +1ms emits both disputeFinalize and automatic j_broadcast; execute exact approvedEntityTxs in order.
  retired.newState.timestamp = armed!.triggerAt;
  const wake = await handleScheduledWakeEntityTx(retired.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: retired.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: retired.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  const approved = wake.approvedEntityTxs ?? [];
  const finTx = approved.find(tx => tx.type === 'disputeFinalize');
  const bcastTx = approved.find(tx => tx.type === 'j_broadcast');
  expect(finTx).toBeDefined();
  expect(bcastTx).toBeDefined();
  const finalizedN4 = await handleDisputeFinalize(wake.newState, finTx as never, fixture.env);
  const sentN4 = await handleJBroadcast(createEntityFrameCandidateState(finalizedN4.newState), bcastTx as never, fixture.env);
  const finalSent = sentN4.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(finalSent).toHaveLength(1);
  expect(finalSent[0]?.finalNonce).toBe(4);
  expect(finalSent[0]?.sig).toBe(freshStored.hanko);
});

test('R4 T2 (I1/I2/I4): reversed draft order [N5, N3] after grace expiry retires N5 and sends N4', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 10;
  const { fixture, localSigner, account, init, freshStored } =
    makeN3N4N5GraceFixture(graceUntilSec, timeoutSec, startSec);

  const state = makeEntityState(fixture, account, (timeoutSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
    initialProofbodyHash: init.proofBodyHash, finalProofbody: init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const fin = await handleDisputeFinalize(state, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, fixture.env);
  const exits = fin.newState.jBatchState?.batch.disputeFinalizations ?? [];
  expect(exits.map(e => e.finalNonce)).toEqual([3, 5]);
  // Reverse draft order to [N5, N3] and expire grace.
  fin.newState.jBatchState!.batch.disputeFinalizations = [exits[1]!, exits[0]!];
  fin.newState.timestamp = (graceUntilSec + 1) * 1000;

  const retired = await handleJBroadcast(createEntityFrameCandidateState(fin.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(retired.jOutputs ?? []).toHaveLength(0);
  expect((retired.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  expect(retired.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(false);
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  const armed = retired.newState.crontabState?.hooks.get(hookId);
  expect(armed?.triggerAt).toBe(retired.newState.timestamp + 1);

  retired.newState.timestamp = armed!.triggerAt;
  const wake = await handleScheduledWakeEntityTx(retired.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: retired.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: retired.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  const approved = wake.approvedEntityTxs ?? [];
  const finTx = approved.find(tx => tx.type === 'disputeFinalize');
  const bcastTx = approved.find(tx => tx.type === 'j_broadcast');
  expect(finTx).toBeDefined();
  expect(bcastTx).toBeDefined();
  const finalizedN4 = await handleDisputeFinalize(wake.newState, finTx as never, fixture.env);
  const sentN4 = await handleJBroadcast(createEntityFrameCandidateState(finalizedN4.newState), bcastTx as never, fixture.env);
  const finalSent = sentN4.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(finalSent).toHaveLength(1);
  expect(finalSent[0]?.finalNonce).toBe(4);
  expect(finalSent[0]?.sig).toBe(freshStored.hanko);
});

test('R4 T3 (I1/I2/I4): N4 in grace under previousBoardHash replaces stale N5 expired under previousBoardHash2', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const env = createEmptyEnv('wave4b3a-r4-t3');
  env.quietRuntimeLogs = true;
  env.state.jReplicas.set('local', {
    chainId: CHAIN_ID,
    contracts: { depository: DEPOSITORY, entityRegistry: ENTITY_REGISTRY, account: ACCOUNT_CONTRACT, clauseEvaluator: CLAUSE_EVALUATOR },
  } as never);
  const b0Wallet = new Wallet(`0x${'01'.repeat(32)}`);
  const b1Wallet = new Wallet(`0x${'02'.repeat(32)}`);
  const b2Wallet = new Wallet(`0x${'04'.repeat(32)}`);
  const localWallet = new Wallet(`0x${'03'.repeat(32)}`);
  const localSigner = localWallet.address.toLowerCase();
  registerSignerKey(env, localSigner, ethers.getBytes(localWallet.privateKey));
  const delays = resolveHankoBoardDelays();
  const hashBoard = (w: Wallet) => hashHankoBoardClaim({
    entityId: ethers.ZeroHash,
    members: [{ entityId: ethers.zeroPadValue(w.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
    threshold: 1n,
    delays,
  });
  const b0 = hashBoard(b0Wallet);
  const b1 = hashBoard(b1Wallet);
  const b2 = hashBoard(b2Wallet);
  const jurisdiction = { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY, entityRegistryAddress: ENTITY_REGISTRY };
  let certifiedBoardState = undefined;
  let blockNumber = 1;
  const push = (event: Parameters<typeof applyCertifiedBoardRegistryEvent>[3]) => {
    const applied = applyCertifiedBoardRegistryEvent(certifiedBoardState, getCertifiedBoardNodeStore(env), jurisdiction, event);
    cacheCertifiedBoardNodes(env, applied.newNodes);
    certifiedBoardState = applied.state;
  };
  push({ type: 'FoundationBootstrapped', data: { boardHash: b0 }, blockNumber: blockNumber++, blockHash: `0x${'a1'.repeat(32)}`, transactionHash: `0x${'b1'.repeat(32)}`, logIndex: 0 });
  push({ type: 'EntityRegistered', data: { entityId: PEER_ENTITY_ID, entityNumber: BigInt(PEER_ENTITY_ID).toString(), boardHash: b0 }, blockNumber: blockNumber++, blockHash: `0x${'a2'.repeat(32)}`, transactionHash: `0x${'b2'.repeat(32)}`, logIndex: 0 });
  // Realistic EntityRegistryOps.sol grace order: epoch 1 retires B0 (validUntil=T+10),
  // epoch 2 retires B1 (validUntil=T+30, previousBoardHash2=B0 validUntil2=T+10).
  push({ type: 'BoardActivated', data: { entityId: PEER_ENTITY_ID, newBoardHash: b1, previousBoardHash: b0, previousBoardValidUntil: String(timeoutSec + 10), boardEpoch: '1' }, blockNumber: blockNumber++, blockHash: `0x${'a3'.repeat(32)}`, transactionHash: `0x${'b3'.repeat(32)}`, logIndex: 0 });
  push({ type: 'BoardActivated', data: { entityId: PEER_ENTITY_ID, newBoardHash: b2, previousBoardHash: b1, previousBoardValidUntil: String(timeoutSec + 30), boardEpoch: '2' }, blockNumber: blockNumber++, blockHash: `0x${'a4'.repeat(32)}`, transactionHash: `0x${'b4'.repeat(32)}`, logIndex: 0 });
  const fixture = { env, oldWallet: b1Wallet, newWallet: b2Wallet, localWallet, oldBoardHash: b1, newBoardHash: b2, certifiedBoardState };

  const account = makeBaseAccount(PEER_ENTITY_ID);
  const proof = buildAccountProofBodyFromJurisdictions(env.state, account);
  const init = makeInitialBody(fixture);
  const n4B1 = signPeerDispute(b1Wallet, account, proof.proofBodyHash, 4);
  const n5B0 = signPeerDispute(b0Wallet, account, proof.proofBodyHash, 5);
  account.counterpartyDisputeProofHanko = n4B1.hanko;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = false;
  account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
  account.counterpartyDisputeHash = n4B1.disputeHash;
  account.state.settlementWorkspace = {
    ops: [], nonceAtSign: 4,
    postSettlementDisputeProof: { nonce: 5, proposerIsLeft: false, proofBodyHash: proof.proofBodyHash, disputeHash: n5B0.disputeHash, rightHanko: n5B0.hanko },
  } as never;
  account.status = 'disputed';
  account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: false,
  };

  const state = makeEntityState(fixture, account, (timeoutSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
    initialProofbodyHash: init.proofBodyHash, finalProofbody: init.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const fin = await handleDisputeFinalize(state, { type: 'disputeFinalize', data: { counterpartyEntityId: PEER_ENTITY_ID } }, env);
  const firstSend = await handleJBroadcast(createEntityFrameCandidateState(fin.newState), { type: 'j_broadcast', data: { automatic: true } }, env);
  expect(firstSend.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(5);

  // At T+15: B0 (previousBoardHash2, N5) expired, B1 (previousBoardHash, N4) is still inside grace until T+30.
  firstSend.newState.timestamp = (timeoutSec + 15) * 1000;
  const aborted = await handleJAbortSentBatch(firstSend.newState, { type: 'j_abort_sent_batch', data: { reason: 'b0-expired', requeueToCurrent: true } }, env);
  const retired = await handleJBroadcast(createEntityFrameCandidateState(aborted.newState), { type: 'j_broadcast', data: { automatic: true } }, env);
  expect(retired.jOutputs ?? []).toHaveLength(0);
  expect((retired.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  const armed = retired.newState.crontabState?.hooks.get(hookId);
  expect(armed?.triggerAt).toBe(retired.newState.timestamp + 1);

  retired.newState.timestamp = armed!.triggerAt;
  const wake = await handleScheduledWakeEntityTx(retired.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: retired.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: retired.newState.timestamp }] } }, env, { manualBroadcastInInput: false });
  const approved = wake.approvedEntityTxs ?? [];
  const finTx = approved.find(tx => tx.type === 'disputeFinalize');
  const bcastTx = approved.find(tx => tx.type === 'j_broadcast');
  expect(finTx).toBeDefined();
  expect(bcastTx).toBeDefined();
  const finalizedN4 = await handleDisputeFinalize(wake.newState, finTx as never, env);
  // N4 is also 'grace', so N3 stays preserved alongside N4.
  expect((finalizedN4.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3, 4]);
  const sentN4 = await handleJBroadcast(createEntityFrameCandidateState(finalizedN4.newState), bcastTx as never, env);
  const finalSent = sentN4.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(finalSent).toHaveLength(1);
  expect(finalSent[0]?.finalNonce).toBe(4);
  expect(finalSent[0]?.sig).toBe(n4B1.hanko);
});

test('R4 T4 (I2/I3): reveal-bearing N3 (D > T) with expired reveal-free N5 and no N4 wakes at D+1 and sends N3', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const revealDeadlineSec = timeoutSec + 100;
  const graceUntilSec = timeoutSec + 10;
  const fixture = makeFixture(graceUntilSec, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const hashlock = `0x${'ab'.repeat(32)}`;
  const revealAccount = makeBaseAccount(PEER_ENTITY_ID, [[hashlock, {
    lockId: hashlock, hashlock, tokenId: 1, amount: 100n,
    timelock: BigInt(revealDeadlineSec * 1000), senderIsLeft: false,
    revealBeforeHeight: 100, createdHeight: 1, createdTimestamp: startSec * 1000,
  }]]);
  const n3Body = buildAccountProofBodyFromJurisdictions(fixture.env.state, revealAccount);
  const n5Account = makeBaseAccount(PEER_ENTITY_ID);
  const n5Body = buildAccountProofBodyFromJurisdictions(fixture.env.state, n5Account);
  const n5Grace = signPeerDispute(fixture.oldWallet, n5Account, n5Body.proofBodyHash, 5);
  n5Account.status = 'disputed';
  n5Account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: n3Body.proofBodyHash, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: true,
  };

  // After N5 expires and is requeued before D+1: N3 waits until D+1, N5 has no submitNotBeforeTimestamp.
  const state = makeEntityState(fixture, n5Account, (graceUntilSec + 1) * 1000);
  state.jBatchState!.batch.disputeFinalizations.push(
    {
      counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
      initialProofbodyHash: n3Body.proofBodyHash, finalProofbody: n3Body.proofBodyStruct,
      starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
      submitNotBeforeTimestamp: revealDeadlineSec + 1,
    },
    {
      counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 5, proposerIsLeft: false,
      initialProofbodyHash: n3Body.proofBodyHash, finalProofbody: n5Body.proofBodyStruct,
      starterArguments: '0x', otherArguments: '0x', sig: n5Grace.hanko, startedByLeft: false, cooperative: false,
    },
  );

  // An absent flag already means "not queued". Writing `false` would add a field and change the state hash.
  const { finalizeQueued: _absent, ...neverQueued } = n5Account.activeDispute;
  const unflaggedState = makeEntityState(fixture, { ...n5Account, activeDispute: neverQueued }, state.timestamp);
  unflaggedState.jBatchState!.batch.disputeFinalizations.push(...structuredClone(state.jBatchState!.batch.disputeFinalizations));
  const unflagged = await handleJBroadcast(createEntityFrameCandidateState(unflaggedState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect((unflagged.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  expect(unflagged.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute).toBeDefined();
  expect('finalizeQueued' in unflagged.newState.accounts.get(PEER_ENTITY_ID)!.activeDispute!).toBe(false);

  const retired = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(retired.jOutputs ?? []).toHaveLength(0);
  expect((retired.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  expect(retired.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(false);
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  const armed1 = retired.newState.crontabState?.hooks.get(hookId);
  expect(armed1?.triggerAt).toBe(retired.newState.timestamp + 1);

  // Wake at +1ms sees only N3 (due at D+1) and reschedules for exact (D+1)*1000.
  retired.newState.timestamp = armed1!.triggerAt;
  const wakeWait = await handleScheduledWakeEntityTx(retired.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: retired.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: retired.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  const armedDue = wakeWait.newState.crontabState?.hooks.get(hookId);
  expect(armedDue?.triggerAt).toBe((revealDeadlineSec + 1) * 1000);

  // Wake at D+1 triggers broadcast of N3 with no unrelated broadcast.
  wakeWait.newState.timestamp = (revealDeadlineSec + 1) * 1000;
  const wakeDue = await handleScheduledWakeEntityTx(wakeWait.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: wakeWait.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: wakeWait.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  expect((wakeDue.approvedEntityTxs ?? []).some(tx => tx.type === 'j_broadcast')).toBe(true);
  const sentN3 = await handleJBroadcast(createEntityFrameCandidateState(wakeDue.newState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  const finalSent = sentN3.newState.jBatchState?.sentBatch?.batch.disputeFinalizations ?? [];
  expect(finalSent).toHaveLength(1);
  expect(finalSent[0]?.finalNonce).toBe(3);
  expect(finalSent[0]?.sig).toBe('0x');
});

test('R5 T4b (Astra R4 P2 / I3): busy sentBatch 500ms before D+1 clamps retryMs to exact D+1', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const revealDeadlineSec = timeoutSec + 100;
  const readyAtMs = (revealDeadlineSec + 1) * 1000;
  const graceUntilSec = timeoutSec + 10;
  const fixture = makeFixture(graceUntilSec, true);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const hashlock = `0x${'ab'.repeat(32)}`;
  const revealAccount = makeBaseAccount(PEER_ENTITY_ID, [[hashlock, {
    lockId: hashlock, hashlock, tokenId: 1, amount: 100n,
    timelock: BigInt(revealDeadlineSec * 1000), senderIsLeft: false,
    revealBeforeHeight: 100, createdHeight: 1, createdTimestamp: startSec * 1000,
  }]]);
  const n3Body = buildAccountProofBodyFromJurisdictions(fixture.env.state, revealAccount);
  const n5Account = makeBaseAccount(PEER_ENTITY_ID);
  const n5Body = buildAccountProofBodyFromJurisdictions(fixture.env.state, n5Account);
  const n5Grace = signPeerDispute(fixture.oldWallet, n5Account, n5Body.proofBodyHash, 5);
  n5Account.status = 'disputed';
  n5Account.activeDispute = {
    startedByLeft: false, initialProofbodyHash: n3Body.proofBodyHash, initialNonce: 3, initialProposerIsLeft: false,
    disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
    observedOnChain: true, observedBlockNumber: 10, finalizeQueued: true,
  };

  // Start 500ms before D+1 with an independent revealSecrets entry taking sentBatch.
  const state = makeEntityState(fixture, n5Account, readyAtMs - 500);
  state.jBatchState!.batch.revealSecrets.push({ transformer: CLAUSE_EVALUATOR, secret: `0x${'cd'.repeat(32)}` });
  state.jBatchState!.batch.disputeFinalizations.push(
    {
      counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false,
      initialProofbodyHash: n3Body.proofBodyHash, finalProofbody: n3Body.proofBodyStruct,
      starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
      submitNotBeforeTimestamp: revealDeadlineSec + 1,
    },
    {
      counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 5, proposerIsLeft: false,
      initialProofbodyHash: n3Body.proofBodyHash, finalProofbody: n5Body.proofBodyStruct,
      starterArguments: '0x', otherArguments: '0x', sig: n5Grace.hanko, startedByLeft: false, cooperative: false,
    },
  );
  const retired = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(retired.newState.jBatchState?.sentBatch?.batch.revealSecrets).toHaveLength(1);
  expect((retired.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => e.finalNonce)).toEqual([3]);
  const hookId = `dispute-deadline:${PEER_ENTITY_ID}`;
  const armed1 = retired.newState.crontabState?.hooks.get(hookId);
  expect(armed1?.triggerAt).toBe(readyAtMs - 499);

  // Wake at +1ms sees busy sentBatch and MUST clamp retryMs to exact readyAtMs (not +1000ms).
  retired.newState.timestamp = armed1!.triggerAt;
  const wakeBusy = await handleScheduledWakeEntityTx(retired.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: retired.newState.timestamp, jobs: [{ kind: 'hook', id: hookId, dueAt: retired.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  expect(wakeBusy.newState.crontabState?.hooks.get(hookId)?.triggerAt).toBe(readyAtMs);

  // sentBatch confirms before D+1; wake at exact readyAtMs emits j_broadcast and sends N3.
  delete wakeBusy.newState.jBatchState!.sentBatch;
  wakeBusy.newState.timestamp = readyAtMs;
  const wakeDue = await handleScheduledWakeEntityTx(wakeBusy.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: readyAtMs, jobs: [{ kind: 'hook', id: hookId, dueAt: readyAtMs }] } }, fixture.env, { manualBroadcastInInput: false });
  const bcastTx = (wakeDue.approvedEntityTxs ?? []).find(tx => tx.type === 'j_broadcast');
  expect(bcastTx).toBeDefined();
  const sentN3 = await handleJBroadcast(createEntityFrameCandidateState(wakeDue.newState), bcastTx as never, fixture.env);
  expect(sentN3.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(3);
  expect(sentN3.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.sig).toBe('0x');
});

test('R4 T6 (I2 isolation + guards): unselected A+B isolation, clean selectedCounterNonce guard, and solo stale guard', async () => {
  const startSec = 1_700_000_000;
  const timeoutSec = startSec + 120;
  const graceUntilSec = timeoutSec + 10;
  const fixture = makeFixture(graceUntilSec, true, [PEER_ENTITY_ID, PEER_B_ENTITY_ID]);
  const localSigner = fixture.localWallet.address.toLowerCase();
  registerSignerKey(fixture.env, localSigner, ethers.getBytes(fixture.localWallet.privateKey));

  const makeEntry = (peerId: string, initialNonce: number) => {
    const acc = makeBaseAccount(peerId);
    const body = buildAccountProofBodyFromJurisdictions(fixture.env.state, acc);
    const init = makeInitialBody(fixture, peerId);
    const n5 = signPeerDispute(fixture.oldWallet, acc, body.proofBodyHash, 5, peerId);
    const n4 = signPeerDispute(fixture.newWallet, acc, body.proofBodyHash, 4, peerId);
    acc.counterpartyDisputeProofHanko = n4.hanko;
    acc.counterpartyDisputeProofNonce = 4;
    acc.counterpartyDisputeProofProposerIsLeft = false;
    acc.counterpartyDisputeProofBodyHash = body.proofBodyHash;
    acc.counterpartyDisputeHash = n4.disputeHash;
    acc.status = 'disputed';
    acc.activeDispute = {
      startedByLeft: false, initialProofbodyHash: init.proofBodyHash, initialNonce, initialProposerIsLeft: false,
      disputeStartTimestamp: startSec, disputeTimeout: timeoutSec, jNonce: 1,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZERO_SEED,
      observedOnChain: true, observedBlockNumber: 10, finalizeQueued: true,
    };
    return { acc, body, init, n5, n4 };
  };

  // Case 1 (Opus P3-2): A and B both unselected; B's N4 leaves into sentBatch while A's stale N5 is retired.
  const a = makeEntry(PEER_ENTITY_ID, 3);
  const b = makeEntry(PEER_B_ENTITY_ID, 4);
  const bHookAt = (graceUntilSec + 1) * 1000 + 500;
  const bothState = makeEntityState(fixture, { [PEER_ENTITY_ID]: a.acc, [PEER_B_ENTITY_ID]: b.acc }, (graceUntilSec + 1) * 1000);
  scheduleHook(bothState.crontabState!, { id: `dispute-deadline:${PEER_B_ENTITY_ID}`, triggerAt: bHookAt, type: 'dispute_deadline', data: { accountId: PEER_B_ENTITY_ID } });
  bothState.jBatchState!.batch.disputeFinalizations.push(
    { counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 3, proposerIsLeft: false, initialProofbodyHash: a.init.proofBodyHash, finalProofbody: a.init.proofBodyStruct, starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false, submitNotBeforeTimestamp: timeoutSec },
    { counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 5, proposerIsLeft: false, initialProofbodyHash: a.init.proofBodyHash, finalProofbody: a.body.proofBodyStruct, starterArguments: '0x', otherArguments: '0x', sig: a.n5.hanko, startedByLeft: false, cooperative: false, submitNotBeforeTimestamp: timeoutSec },
    { counterentity: PEER_B_ENTITY_ID, initialNonce: 4, finalNonce: 4, proposerIsLeft: false, initialProofbodyHash: b.init.proofBodyHash, finalProofbody: b.init.proofBodyStruct, starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false, submitNotBeforeTimestamp: timeoutSec },
  );
  const bothRes = await handleJBroadcast(createEntityFrameCandidateState(bothState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(bothRes.newState.jBatchState?.sentBatch?.batch.disputeFinalizations.map(e => [e.counterentity, e.finalNonce])).toEqual([[PEER_B_ENTITY_ID, 4]]);
  expect((bothRes.newState.jBatchState?.batch.disputeFinalizations ?? []).map(e => [e.counterentity, e.finalNonce])).toEqual([[PEER_ENTITY_ID, 3]]);
  expect(bothRes.newState.accounts.get(PEER_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(false);
  expect(bothRes.newState.crontabState?.hooks.get(`dispute-deadline:${PEER_ENTITY_ID}`)?.triggerAt).toBe(bothRes.newState.timestamp + 1);
  expect(bothRes.newState.accounts.get(PEER_B_ENTITY_ID)?.activeDispute?.finalizeQueued).toBe(true);
  expect(bothRes.newState.crontabState?.hooks.get(`dispute-deadline:${PEER_B_ENTITY_ID}`)?.triggerAt).toBe(bHookAt);

  // After B's sentBatch clears, A wakes and executes approvedEntityTxs to send N4.
  delete bothRes.newState.jBatchState!.sentBatch;
  bothRes.newState.timestamp += 1;
  const hookA = `dispute-deadline:${PEER_ENTITY_ID}`;
  const wakeA = await handleScheduledWakeEntityTx(bothRes.newState, { type: 'scheduledWake', data: { version: 1, proposerSignerId: localSigner, dueAt: bothRes.newState.timestamp, jobs: [{ kind: 'hook', id: hookA, dueAt: bothRes.newState.timestamp }] } }, fixture.env, { manualBroadcastInInput: false });
  const finA = (wakeA.approvedEntityTxs ?? []).find(tx => tx.type === 'disputeFinalize');
  const bcastA = (wakeA.approvedEntityTxs ?? []).find(tx => tx.type === 'j_broadcast');
  expect(finA).toBeDefined();
  expect(bcastA).toBeDefined();
  const finalizedA = await handleDisputeFinalize(wakeA.newState, finA as never, fixture.env);
  const sentA = await handleJBroadcast(createEntityFrameCandidateState(finalizedA.newState), bcastA as never, fixture.env);
  expect(sentA.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.counterentity).toBe(PEER_ENTITY_ID);
  expect(sentA.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(4);
  expect(sentA.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.sig).toBe(a.n4.hanko);

  // Case 2 (Opus P3-2): selectedCounterNonce=5 guard on a clean [N5]-only state (no unreachable initial exit paired).
  const sel = makeEntry(PEER_B_ENTITY_ID, 4);
  sel.acc.activeDispute = {
    ...sel.acc.activeDispute!,
    selectedCounterNonce: 5,
    selectedCounterProofbodyHash: sel.body.proofBodyHash,
    selectedCounterProposerIsLeft: false,
  };
  const selState = makeEntityState(fixture, sel.acc, (graceUntilSec + 1) * 1000);
  selState.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_B_ENTITY_ID, initialNonce: 4, finalNonce: 5, proposerIsLeft: false,
    initialProofbodyHash: sel.init.proofBodyHash, finalProofbody: sel.body.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: sel.n5.hanko, startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const selRes = await handleJBroadcast(createEntityFrameCandidateState(selState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(selRes.newState.jBatchState?.sentBatch?.batch.disputeFinalizations).toHaveLength(1);
  expect(selRes.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(5);

  // Case 3: Solo stale counter-finalize (no initial-body exit in draft) is NOT retired.
  const soloState = makeEntityState(fixture, a.acc, (graceUntilSec + 1) * 1000);
  soloState.jBatchState!.batch.disputeFinalizations.push({
    counterentity: PEER_ENTITY_ID, initialNonce: 3, finalNonce: 5, proposerIsLeft: false,
    initialProofbodyHash: a.init.proofBodyHash, finalProofbody: a.body.proofBodyStruct,
    starterArguments: '0x', otherArguments: '0x', sig: a.n5.hanko, startedByLeft: false, cooperative: false,
    submitNotBeforeTimestamp: timeoutSec,
  });
  const soloRes = await handleJBroadcast(createEntityFrameCandidateState(soloState), { type: 'j_broadcast', data: { automatic: true } }, fixture.env);
  expect(soloRes.newState.jBatchState?.sentBatch?.batch.disputeFinalizations).toHaveLength(1);
  expect(soloRes.newState.jBatchState?.sentBatch?.batch.disputeFinalizations[0]?.finalNonce).toBe(5);
});
