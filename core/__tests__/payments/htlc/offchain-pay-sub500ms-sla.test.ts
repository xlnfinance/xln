import { describe, expect, test } from 'bun:test';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import {
  accountTransitionView,
  beginAccountTransition,
  discardAccountTransition,
  publishAccountTransition,
} from '../../../account/state/candidate-overlay';
import { createDefaultDelta } from '../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { handleDirectPayment } from '../../../account/tx/handlers/balance/direct-payment';
import { handleHtlcLock } from '../../../account/tx/handlers/htlc/lock';
import { handleHtlcResolve } from '../../../account/tx/handlers/htlc/resolve';
import { createBookIntentProgram, applyBookIntentProgram } from '../../../entity/books/book-intents';
import {
  applyCommittedHtlcLockFollowup,
  applyHtlcSecretFollowups,
} from '../../../entity/tx/handlers/account/committed-htlc-followups';
import { createEmptyEnv } from '../../../runtime';
import { getPrevFrameHash } from '../../../entity/consensus/frame/lineage';
import type { EntityState } from '../../../entity/types';
import { resolveHtlcTimingProfile } from '../../../config/constants';
import { paymentRevealHeightDeltaBlocks } from '../../../types/finance/payment';
import { hashOpaqueHtlcCiphertext } from '../../../protocol/htlc/multi-recipient';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { isLeftEntity } from '../../../protocol/identity/entity-id';
import type { AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import { addr, makeAccount as makeCanonicalAccount, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';

const SLA_MAX_MS = 500;
const TOKEN_ID = 1;
const INITIAL_COLLATERAL = 1_000_000n;
const DIRECT_AMOUNT = 1_000n;
const ROUTED_IN_AMOUNT = 1_000n;
const ROUTED_OUT_AMOUNT = 990n;
const J_HEIGHT = 10;
const NOW_MS = 100_000;
const BLOCK_TIME_MS = 1_000;
const TIMELOCK_MS = BigInt(NOW_MS) + 2n * BigInt(resolveHtlcTimingProfile(31337).minTimelockDeltaMs);
const REVEAL_BEFORE_HEIGHT = J_HEIGHT + 2 * paymentRevealHeightDeltaBlocks(BLOCK_TIME_MS, 31337);

const ALICE = `0x${'11'.repeat(32)}`;
const HUB = `0x${'22'.repeat(32)}`;
const BOB = `0x${'33'.repeat(32)}`;
const DOMAIN = { chainId: 31337, depositoryAddress: `0x${'44'.repeat(20)}` };
const OPAQUE = {
  version: 'xln:htlc-opaque:aes-gcm' as const,
  ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const hexId = (seed: number): string => `0x${seed.toString(16).padStart(64, '0')}`;

const makeSeededAccount = async (leftEntity: string, rightEntity: string): Promise<AccountReplica> => {
  const delta = {
    ...createDefaultDelta(TOKEN_ID, { left: INITIAL_COLLATERAL, right: INITIAL_COLLATERAL }),
    collateral: INITIAL_COLLATERAL,
    ondelta: INITIAL_COLLATERAL,
  };
  const account = makeCanonicalAccount(leftEntity, rightEntity);
  account.proofHeader = { fromEntity: leftEntity, toEntity: rightEntity, nextProofNonce: 1 };
  account.currentHeight = 1;
  account.state.domain = { ...DOMAIN };
  account.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[TOKEN_ID, delta]]);
  const frame: AccountFrame = {
    height: 1,
    timestamp: NOW_MS,
    jHeight: J_HEIGHT,
    accountTxs: [],
    prevFrameHash: 'genesis',
    accountStateRoot: `0x${'00'.repeat(32)}`,
    stateHash: '',
  };
  frame.stateHash = await computeFrameHash(frame);
  account.currentFrame = frame;
  return account;
};

const commitAccountTx = async (
  account: AccountReplica,
  tx: Extract<AccountTx, { type: 'direct_payment' | 'htlc_lock' | 'htlc_resolve' }>,
  byLeft: boolean,
  source: string,
): Promise<AccountFrame> => {
  const overlay = beginAccountTransition(account);
  const view = accountTransitionView(overlay);
  const result = tx.type === 'direct_payment'
    ? handleDirectPayment(view, tx, byLeft)
    : tx.type === 'htlc_lock'
      ? await handleHtlcLock(view, tx, byLeft, J_HEIGHT, NOW_MS)
      : await handleHtlcResolve(view.state, tx, byLeft, J_HEIGHT, NOW_MS);
  if (!result.ok) {
    discardAccountTransition(overlay);
    throw new Error(`TX_REJECTED:${tx.type}:${result.rejection.message}`);
  }
  const commit = publishAccountTransition(account, overlay, source);
  const frame: AccountFrame = {
    height: account.currentHeight + 1,
    timestamp: NOW_MS,
    jHeight: J_HEIGHT,
    accountTxs: [tx],
    prevFrameHash: account.currentFrame.stateHash,
    accountStateRoot: commit.accountStateRoot,
    stateHash: '',
  };
  frame.stateHash = await computeFrameHash(frame);
  account.currentFrame = frame;
  account.currentHeight = frame.height;
  return frame;
};

const runDirectPayment = async (amount: bigint): Promise<number> => {
  const aliceToBob = await makeSeededAccount(ALICE, BOB);
  const byLeft = isLeftEntity(ALICE, BOB);
  const tx: Extract<AccountTx, { type: 'direct_payment' }> = {
    type: 'direct_payment',
    data: {
      tokenId: TOKEN_ID,
      amount,
      route: [BOB],
      fromEntityId: ALICE,
      toEntityId: BOB,
      deliveryMode: 'direct',
      description: 'sub500ms-sla-direct',
    },
  };
  const start = performance.now();
  const receipt = await commitAccountTx(aliceToBob, tx, byLeft, 'sla-direct');
  const elapsedMs = performance.now() - start;

  expect(receipt.stateHash).toMatch(/^0x[0-9a-f]{64}$/i);
  expect(aliceToBob.state.deltas.get(TOKEN_ID)?.offdelta).toBe(-amount);
  return elapsedMs;
};

const runHubRoutedHtlcPayment = async (seed: number): Promise<number> => {
  const secret = hexId(seed);
  const hashlock = hashHtlcSecret(secret);
  const envelopeHash = hashOpaqueHtlcCiphertext(OPAQUE);
  const aliceHub = await makeSeededAccount(ALICE, HUB);
  const hubBob = await makeSeededAccount(HUB, BOB);
  const hubState: EntityState = makeState(HUB, addr('22'), makeJurisdiction('Ethereum', 31337, '44', '55'));
  hubState.timestamp = NOW_MS;
  const env = createEmptyEnv('payment-latency');
  env.state.timestamp = NOW_MS;
  const hubAccounts = openWritableEntityAccounts(hubState);
  hubAccounts.set(BOB, hubBob);
  hubState.accounts = hubAccounts;

  const lockTx: Extract<AccountTx, { type: 'htlc_lock' }> = {
    type: 'htlc_lock',
    data: {
      lockId: hashlock,
      hashlock,
      tokenId: TOKEN_ID,
      amount: ROUTED_IN_AMOUNT,
      timelock: TIMELOCK_MS,
      revealBeforeHeight: REVEAL_BEFORE_HEIGHT,
      envelope: OPAQUE,
    },
  };

  const start = performance.now();

  // Leg 1: Alice -> Hub lock commit
  const inboundFrame = await commitAccountTx(aliceHub, lockTx, isLeftEntity(ALICE, HUB), 'sla-htlc-in-lock');
  const program = createBookIntentProgram();
  const forwardedTxs: Array<{ accountId: string; tx: AccountTx }> = [];
  const preparedBinding = {
    fromEntityId: ALICE,
    toEntityId: HUB,
    domain: DOMAIN,
    accountFrameHash: inboundFrame.stateHash,
    accountHeight: inboundFrame.height,
    hashlock,
    tokenId: TOKEN_ID,
    amount: ROUTED_IN_AMOUNT,
    timelock: TIMELOCK_MS,
    revealBeforeHeight: REVEAL_BEFORE_HEIGHT,
    envelopeHash,
  };
  const prepared = {
    binding: preparedBinding,
    outcome: { kind: 'forward' as const, nextHopEntityId: BOB, forwardAmount: ROUTED_OUT_AMOUNT, innerEnvelope: OPAQUE },
  };
  const proposerSignerId = hubState.config.validators[0]!;
  applyCommittedHtlcLockFollowup(
    {
      env, newState: hubState,
      input: {
        kind: 'ack_frame', fromEntityId: ALICE, toEntityId: HUB, domain: DOMAIN,
        disputeConfig: aliceHub.state.disputeConfig, proposal: { frame: inboundFrame },
      },
      accountTxs: forwardedTxs, candidateEffects: [], consumedPreparedHtlcBindings: new Set(),
      infraContext: {
        version: 1, entityId: HUB, proposerSignerId, proposerReplicaId: [HUB, proposerSignerId].join(':'),
        parentFrameHash: getPrevFrameHash(hubState), height: hubState.height + 1, gossipProfiles: [], peerAssertions: [],
        htlc: { version: 1, entries: [prepared], originated: [] },
      },
      preparedHtlcEntriesByBinding: new Map([[inboundFrame.stateHash + ':' + hashlock, prepared]]),
      bookIntentSlot: program.openSlot(),
    },
    lockTx,
    inboundFrame,
    isLeftEntity(ALICE, HUB),
    true,
  );
  applyBookIntentProgram(hubState, program);

  // Leg 2: Hub -> Bob forward lock commit
  const outboundLockTx = forwardedTxs.find(entry => entry.accountId === BOB && entry.tx.type === 'htlc_lock')?.tx;
  if (!outboundLockTx || outboundLockTx.type !== 'htlc_lock') {
    throw new Error('SLA_HTLC_FORWARD_LOCK_MISSING');
  }
  await commitAccountTx(hubBob, outboundLockTx, isLeftEntity(HUB, BOB), 'sla-htlc-out-lock');

  // Leg 2 settle: Bob reveals preimage to Hub
  const bobResolveTx: Extract<AccountTx, { type: 'htlc_resolve' }> = {
    type: 'htlc_resolve',
    data: { lockId: hashlock, outcome: 'secret', secret },
  };
  const revealFrame = await commitAccountTx(hubBob, bobResolveTx, isLeftEntity(BOB, HUB), 'sla-htlc-out-resolve');

  // Hub propagates secret back to Alice leg
  const secretProgram = createBookIntentProgram();
  const inboundResolves: Array<{ accountId: string; tx: AccountTx }> = [];
  applyHtlcSecretFollowups(
    {
      env, newState: hubState,
      input: {
        kind: 'ack_frame', fromEntityId: BOB, toEntityId: HUB, domain: DOMAIN,
        disputeConfig: hubBob.state.disputeConfig, proposal: { frame: revealFrame },
      },
      accountTxs: inboundResolves, candidateEffects: [], consumedPreparedHtlcBindings: new Set(),
      bookIntentSlot: secretProgram.openSlot(),
    },
    [{ secret, hashlock }],
    [hashlock],
  );
  applyBookIntentProgram(hubState, secretProgram);

  // Leg 1 settle: Hub claims from Alice -> committed receipt
  const aliceResolveTx = inboundResolves.find(entry => entry.accountId === ALICE && entry.tx.type === 'htlc_resolve')?.tx;
  if (!aliceResolveTx || aliceResolveTx.type !== 'htlc_resolve') {
    throw new Error('SLA_HTLC_INBOUND_RESOLVE_MISSING');
  }
  const finalReceipt = await commitAccountTx(aliceHub, aliceResolveTx, isLeftEntity(HUB, ALICE), 'sla-htlc-in-resolve');
  const elapsedMs = performance.now() - start;

  expect(finalReceipt.stateHash).toMatch(/^0x[0-9a-f]{64}$/i);
  expect(aliceHub.state.locks.size).toBe(0);
  expect(hubBob.state.locks.size).toBe(0);
  expect(aliceHub.state.deltas.get(TOKEN_ID)?.leftHold).toBe(0n);
  expect(hubBob.state.deltas.get(TOKEN_ID)?.leftHold).toBe(0n);
  expect(aliceHub.state.deltas.get(TOKEN_ID)?.offdelta).toBe(-ROUTED_IN_AMOUNT);
  expect(hubBob.state.deltas.get(TOKEN_ID)?.offdelta).toBe(-ROUTED_OUT_AMOUNT);
  expect(hubState.paybook.feesEarned).toBe(ROUTED_IN_AMOUNT - ROUTED_OUT_AMOUNT);
  return elapsedMs;
};

describe('off-chain payment sub-500ms SLA', () => {
  test('direct off-chain payment commits within 500ms (warmup excluded)', async () => {
    await runDirectPayment(1n);
    const elapsedMs = await runDirectPayment(DIRECT_AMOUNT);
    console.log(`[SLA] direct off-chain pay submit->committed receipt: ${elapsedMs.toFixed(2)} ms (limit ${SLA_MAX_MS} ms)`);
    expect(elapsedMs).toBeLessThan(SLA_MAX_MS);
  });

  test('hub-routed off-chain HTLC payment commits within 500ms (warmup excluded)', async () => {
    await runHubRoutedHtlcPayment(1);
    const elapsedMs = await runHubRoutedHtlcPayment(2);
    console.log(`[SLA] hub-routed HTLC pay submit->committed receipt: ${elapsedMs.toFixed(2)} ms (limit ${SLA_MAX_MS} ms)`);
    expect(elapsedMs).toBeLessThan(SLA_MAX_MS);
  });
});
