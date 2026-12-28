import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';
import { AbiCoder, Wallet, ethers } from 'ethers';
import { buildBoardQuorumHanko } from '../../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays } from '../../../hanko/claims';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../jurisdiction/machine/board-registry';
import { findExactSignedProofBodyPull } from '../../../account/pull-registry-settlement';
import { executeCrontab, initCrontab, scheduleHook } from '../../../entity/scheduler';
import { earliestDerivedDeadline } from '../../../entity/scheduler/derived-deadlines';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';
import { getEntityLeaderState } from '../../../entity/consensus/leader';
import { buildStartedExitSwapArguments, capturePreFreezeSwapFills } from '../../../entity/dispute-arguments';
import { collectKnownProofBodyPaymentRevealSecrets } from '../../../entity/dispute-payment-reveals';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';
import { handleJBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { handleR2C } from '../../../entity/tx/handlers/j-batch/moves/r2c';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import { getJEventJurisdictionRef } from '../../../jurisdiction/machine/event-observation';
import { initJBatch } from '../../../jurisdiction/machine/batch';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
  hashProofBodyStruct,
} from '../../../protocol/dispute/proof-builder';
import { encodeInt512 } from '../../../protocol/crypto/abi-money';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { exclusiveUnixMsBigIntToUnixS } from '../../../protocol/units';
import { createEmptyEnv } from '../../../runtime';
import { applyJEventRange } from '../../helpers/j-history';
import {
  addr,
  entity,
  installJurisdictions,
  makeJurisdiction,
  makeState,
  markPeerSigned,
  openWritableEntityAccounts,
  registerTestSigner,
  secret,
} from '../../helpers/cross-j';

test('payment reveals follow the payments of the body and ignore unrelated paybook evidence', () => {
  const state = makeState(entity('11'), addr('31'), makeJurisdiction('secret', 31337, '21', '22'), entity('22'));
  const coder = AbiCoder.defaultAbiCoder();
  const secrets = ['61', '62', '63'].map(byte => entity(byte));
  for (const secret of secrets) {
    const hashlock = hashHtlcSecret(secret);
    state.paybook.entries.set(hashlock, { hashlock, secret, inboundEntity: entity('22'), createdTimestamp: 1 });
  }
  const body = {
    watchSeed: entity('33'),
    leftResponseSeconds: 10,
    rightResponseSeconds: 20,
    offdeltas: [encodeInt512(7n)],
    tokenIds: [1],
    transformers: [[], [secrets[1]!], [secrets[0]!]].map(payments => ({
      transformerAddress: addr('44'),
      allowances: [],
      encodedBatch: coder.encode(
        [BATCH_ABI],
        [
          {
            payment: payments.map(secret => ({
              deltaIndex: 0,
              amount: { negative: false, magnitude: 10n },
              revealedUntilTimestamp: 1000,
              hash: hashHtlcSecret(secret),
            })),
            swap: [],
            pull: [],
            loans: [],
          },
        ],
      ),
    })),
  };
  const collect = (counterparty: string, evaluator: string, nowSec: number) => collectKnownProofBodyPaymentRevealSecrets(
    body, hashlock => state.paybook.entries.get(hashlock), counterparty, evaluator, nowSec,
  );
  expect(collect(entity('22'), addr('44'), 1_000)).toEqual([secrets[1]!, secrets[0]!]);
  expect(collect(entity('22'), addr('44'), 1_001)).toEqual([]);
  expect(collect(entity('55'), addr('44'), 1_000)).toEqual([]);
  expect(collect(entity('22'), addr('55'), 1_000)).toEqual([]);
  state.paybook.entries.get(hashHtlcSecret(secrets[1]!))!.secret = secrets[2];
  expect(collect(entity('22'), addr('44'), 1_000)).toEqual([secrets[0]!]);
  state.paybook.entries.get(hashHtlcSecret(secrets[0]!))!.revealedOnChain = true;
  expect(collect(entity('22'), addr('44'), 1_000)).toEqual([]);
});

test('a reveal leaves before an aborted batch that may keep reverting', async () => {
  const env = createEmptyEnv('reveal-before-recovery');
  const jurisdiction = makeJurisdiction('reveal-before-recovery', 31_337, '31', '32');
  installJurisdictions(env, jurisdiction);
  const state = makeState(entity('11'), addr('31'), jurisdiction, entity('22'));
  const aborted = { ...initJBatch().batch, reserveToReserve: [{ receivingEntity: entity('22'), tokenId: 1, amount: 5n }] };
  const revealSecrets = [{ transformer: addr('51'), secret: secret('61') }];
  state.jBatchState = { ...initJBatch(), recoveryBatches: [aborted] };
  state.jBatchState.batch.revealSecrets = revealSecrets;
  const { newState } = await handleJBroadcast(createEntityFrameCandidateState(state), { type: 'j_broadcast', data: {} }, env);
  expect(newState.jBatchState!.sentBatch!.batch).toEqual({ ...initJBatch().batch, revealSecrets });
  expect(newState.jBatchState!.recoveryBatches).toEqual([aborted]);
});

const auditJurisdiction = makeJurisdiction('audit-dispute-reg', 31_337, '31', '32');
const auditHubId = entity('11');
const auditPeerId = entity('22');
const auditSignerId = addr('41');
const auditTransformerAddress = addr('51');

describe('audit dispute and HTLC regressions', () => {
  // The start itself may still wait in our draft: a frozen Account reveals before the chain shows any dispute.
  test.each(['preparing', 'our start queued', 'our start observed', 'their start observed'] as const)('a frozen Account reveals a secret on chain once, until the deadline of the payment (%s)', async stage => {
    const env = createEmptyEnv('reveal-once');
    env.quietRuntimeLogs = true;
    installJurisdictions(env, auditJurisdiction);
    env.state.jReplicas.get(auditJurisdiction.name)!.contracts.clauseEvaluator = auditTransformerAddress;
    const state = makeState(auditHubId, auditSignerId, auditJurisdiction, auditPeerId);
    state.timestamp = 900_000;
    state.crontabState = initCrontab();
    state.jBatchState = initJBatch();
    const preimage = secret('61');
    const hashlock = hashHtlcSecret(preimage);
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId)!;
    account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock, hashlock, timelock: 5_000_000n, revealBeforeHeight: 1_000, amount: 10n, tokenId: 1,
      senderIsLeft: false, createdHeight: 1, createdTimestamp: state.timestamp,
    });
    if (stage === 'preparing') {
      account.status = 'dispute_preparing';
      account.disputePrepare = { startedAt: state.timestamp, readyAfter: state.timestamp, reason: 'test' };
    } else {
      account.status = 'disputed';
      account.activeDispute = {
        startedByLeft: stage !== 'their start observed', initialNonce: 1, initialProposerIsLeft: false, jNonce: 0,
        initialProofbodyHash: buildAccountProofBody(account, auditTransformerAddress).proofBodyHash,
        disputeTimeout: 2_000, disputeStartTimestamp: 500, observedOnChain: stage !== 'our start queued', observedBlockNumber: 1,
        starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ethers.ZeroHash,
      };
    }
    const learn = (key: string, value: string) => state.paybook.entries.set(key, {
      hashlock: key, secret: value, tokenId: 1, amount: 10n, inboundEntity: auditPeerId, createdTimestamp: state.timestamp,
      secretAckPending: true, secretAckStartedAt: state.timestamp, secretAckDeadlineAt: state.timestamp + 120_000,
    });
    const wake = async (): Promise<string[]> => {
      const outputs = await executeCrontab(env, { entityId: state.entityId, state }, state.crontabState!, {
        manualBroadcastInInput: false, bookIntentSlot: createBookIntentProgram().openSlot(),
      });
      return outputs.flatMap(output => (output.entityTxs ?? []).map(tx => tx.type));
    };
    const sent = (revealSecrets: { transformer: string; secret: string }[]) => ({
      batch: { ...initJBatch().batch, revealSecrets }, batchHash: ethers.ZeroHash, encodedBatch: '0x', entityNonce: 1,
      firstSubmittedAt: state.timestamp, lastSubmittedAt: state.timestamp, submitAttempts: 1,
    });
    // Nothing is known yet, and a secret of a payment outside the disputed state is nobody's evidence.
    learn(hashHtlcSecret(secret('62')), secret('62'));
    expect(earliestDerivedDeadline(state)).toBeNull();
    // T has passed, yet the payment is open for longer: a Hub may learn its secret only now.
    state.timestamp = 3_000_000;
    learn(hashlock, preimage);
    expect(earliestDerivedDeadline(state)).toBe(3_000_000);
    // An unrelated batch is in flight: the draft takes the reveal now and follows it.
    state.jBatchState.sentBatch = sent([]);
    expect(await wake()).toEqual(['j_broadcast']);
    const reveal = [{ transformer: auditTransformerAddress, secret: preimage }];
    expect(state.jBatchState.batch.revealSecrets).toEqual(reveal);
    expect(earliestDerivedDeadline(state)).toBeNull();
    // The reveal itself is in flight.
    state.jBatchState = { ...initJBatch(), sentBatch: sent(reveal) };
    expect(earliestDerivedDeadline(state)).toBeNull();
    // It is mined: nothing is left to pay for until the dispute ends.
    state.jBatchState = initJBatch();
    const unmined = structuredClone(state.paybook.entries.get(hashlock)!);
    const program = createBookIntentProgram();
    applyKnownHtlcSecret(state, [], hashlock, preimage, 5, program.openSlot());
    applyBookIntentProgram(state, program);
    expect(earliestDerivedDeadline(state)).toBeNull();
    // The chain counts no reveal after the deadline.
    state.paybook.entries.set(hashlock, unmined);
    expect(earliestDerivedDeadline(state)).toBe(3_000_000);
    state.timestamp = 5_000_000;
    expect(earliestDerivedDeadline(state)).toBeNull();
  });

  test('S1-3: secret ACK timeout prepareDispute schedules j_broadcast in the same wake frame', async () => {
    const env = createEmptyEnv('s1-3');
    env.quietRuntimeLogs = true;
    installJurisdictions(env, auditJurisdiction);
    const state = makeState(auditHubId, auditSignerId, auditJurisdiction, auditPeerId);
    state.timestamp = 120_000;
    state.leaderState = { view: 0, activeValidatorId: auditSignerId, changedAtHeight: 0 };
    state.crontabState = initCrontab();
    const preimage = secret('62');
    const hashlock = hashHtlcSecret(preimage);
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    markPeerSigned(account);
    account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock,
      hashlock,
      timelock: 150_000n,
      revealBeforeHeight: 1_000,
      amount: 10n,
      tokenId: 1,
      senderIsLeft: false,
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    state.paybook.entries.set(hashlock, {
      hashlock,
      secret: preimage,
      tokenId: 1,
      amount: 10n,
      inboundEntity: auditPeerId,
      inboundLockId: hashlock,
      secretAckPending: true,
      secretAckStartedAt: 100_000,
      secretAckDeadlineAt: 220_000,
      createdTimestamp: 1_000,
    });

    const wake = await handleScheduledWakeEntityTx(state, {
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: auditSignerId,
          dueAt: 120_000,
          jobs: [{ kind: 'hook', id: `htlc-secret-ack:${hashlock}`, dueAt: 120_000 }],
        },
      }, env, { bookIntentSlot: createBookIntentProgram().openSlot(), manualBroadcastInInput: false });
    expect((wake.approvedEntityTxs ?? []).map(tx => tx.type)).toEqual(['prepareDispute', 'j_broadcast']);
  });

  test("a forwarder learns the secret from a stranger's registry reveal and is paid upstream", async () => {
    const env = createEmptyEnv('stranger-reveal');
    env.quietRuntimeLogs = true;
    const signerId = registerTestSigner(env, 'stranger-reveal-seed', '1').toLowerCase();
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;

    const state = makeState(auditHubId, signerId, auditJurisdiction, auditPeerId);
    state.timestamp = 120_000;
    const preimage = secret('63');
    const hashlock = hashHtlcSecret(preimage);
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 10n,
      inboundEntity: auditPeerId,
      outboundEntity: entity('33'),
      pendingFee: 2n,
      createdTimestamp: 1_000,
    });
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    markPeerSigned(account);
    account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock,
      hashlock,
      timelock: 150_000n,
      revealBeforeHeight: 1_000,
      amount: 10n,
      tokenId: 1,
      senderIsLeft: false,
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    const res = await applyJEventRange(state, {
      from: getEntityLeaderState(state).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event: {
        type: 'SecretRevealed',
        data: { hashlock, revealer: entity('99'), secret: preimage },
      },
      observedAt: 120_000,
      blockNumber: 1,
      blockHash: entity('99'),
    }, env);
    expect(res.newState.paybook.entries.get(hashlock)).toMatchObject({
      secret: preimage, revealedOnChain: true, secretAckPending: true,
    });
    expect(res.newState.paybook.feesEarned).toBe(2n);
    expect(res.accountTxs).toContainEqual({
      accountId: auditPeerId,
      tx: { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret: preimage } },
    });
  });

  test('the answer to a stale start carries the reveal of a payment that only the newer proof holds', async () => {
    const env = createEmptyEnv('counter-with-reveal');
    env.quietRuntimeLogs = true;
    const signerId = registerTestSigner(env, 'counter-with-reveal-seed', '1').toLowerCase();
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;
    const state = makeState(auditHubId, signerId, auditJurisdiction, auditPeerId);
    state.timestamp = 120_000;
    const preimage = secret('64');
    const hashlock = hashHtlcSecret(preimage);
    state.paybook.entries.set(hashlock, {
      hashlock, secret: preimage, tokenId: 1, amount: 10n, inboundEntity: auditPeerId, createdTimestamp: 1_000,
    });
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    const stale = buildAccountProofBody(account, auditTransformerAddress);
    account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock, hashlock, timelock: 5_000_000n, revealBeforeHeight: 1_000, amount: 10n, tokenId: 1,
      senderIsLeft: false, createdHeight: 1, createdTimestamp: 1_000,
    });
    const newest = buildAccountProofBody(account, auditTransformerAddress);
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = newest.proofBodyHash;
    account.counterpartyDisputeProofHanko = '0x1234';
    account.counterpartyDisputeHash = createDisputeProofHashWithNonce(account.state, newest.proofBodyHash, {
      chainId: auditJurisdiction.chainId!, depositoryAddress: auditJurisdiction.depositoryAddress!,
    }, 2, false);
    const { newState } = await applyJEventRange(state, {
      from: getEntityLeaderState(state).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event: {
        type: 'DisputeStarted',
        blockNumber: 1,
        data: {
          sender: auditPeerId,
          counterentity: auditHubId,
          nonce: '1',
          proposerIsLeft: false,
          proofbodyHash: stale.proofBodyHash,
          watchSeed: stale.proofBodyStruct.watchSeed,
          initialProofbody: stale.proofBodyStruct,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
          starterCounterProofbodyHash: ethers.ZeroHash,
          disputeTimeout: '140',
          disputeStartTimestamp: '120',
          leftResponseSeconds: '10',
          rightResponseSeconds: '10',
        },
      },
      observedAt: 120_000,
      blockNumber: 1,
      blockHash: entity('93'),
    }, env);
    const { newState: answered } = await handleJBroadcast(createEntityFrameCandidateState(newState), { type: 'j_broadcast', data: {} }, env);
    expect(answered.jBatchState!.sentBatch!.batch).toMatchObject({
      counterDisputes: [{ counterNonce: 2 }],
      revealSecrets: [{ transformer: auditTransformerAddress, secret: preimage }],
    });
  });

  test('GPT cross-j & R2C: empty transformers decode to undefined while closed accounts refuse R2C', async () => {
    const pull = {
      pullId: 'source', tokenId: 1, amount: 10n,
      fullHash: entity('aa'),
      partialRoot: entity('bb'),
      signedAmount: 10n,
    };
    const emptyProof = { watchSeed: ethers.ZeroHash, offdeltas: [], transformers: [] };
    expect(findExactSignedProofBodyPull(emptyProof, pull, 'source', auditTransformerAddress)).toBeUndefined();
    const opaqueOnly = {
      watchSeed: ethers.ZeroHash,
      offdeltas: [],
      transformers: [{ transformerAddress: addr('99'), encodedBatch: '0x' }],
    };
    expect(() => findExactSignedProofBodyPull(opaqueOnly, pull, 'source', auditTransformerAddress)).toThrow(
      'CROSS_J_FINAL_CLAUSE_EVALUATOR_MISSING',
    );

    const env = createEmptyEnv('gpt-r2c-closed');
    env.quietRuntimeLogs = true;
    installJurisdictions(env, auditJurisdiction);
    const state = makeState(auditHubId, auditSignerId, auditJurisdiction, auditPeerId);
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    account.status = 'disputed';
    state.reserves.set(1, 1_000n);
    await expect((async () => handleR2C(createEntityFrameCandidateState(state), {
      type: 'r2c',
      data: { counterpartyId: auditPeerId, tokenId: 1, amount: 100n },
    }, env))()).rejects.toMatchObject({ disposition: 'reject', rejection: expect.stringContaining('is disputed') });
    expect(state.jBatchState?.batch.reserveToCollateral ?? []).toHaveLength(0);
  });

  const signRegisteredPeerDisputeHanko = (
    env: ReturnType<typeof createEmptyEnv>,
    state: ReturnType<typeof makeState>,
    account: NonNullable<ReturnType<ReturnType<typeof openWritableEntityAccounts>['getForWrite']>>,
    proofBodyHash: string,
    nonce: number,
    proposerIsLeft: boolean,
  ) => {
    const peerWallet = new Wallet(`0x${'22'.repeat(32)}`);
    const boardHash = hashHankoBoardClaim({
      entityId: ethers.ZeroHash,
      members: [{ entityId: ethers.zeroPadValue(peerWallet.address, 32).toLowerCase() as `0x${string}`, weight: 1n }],
      threshold: 1n,
      delays: resolveHankoBoardDelays(),
    });
    const jurisdiction = {
      chainId: auditJurisdiction.chainId!,
      depositoryAddress: auditJurisdiction.depositoryAddress!,
      entityRegistryAddress: auditJurisdiction.entityRegistryAddress!,
    };
    const bootstrapped = applyCertifiedBoardRegistryEvent(
      undefined,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      {
        type: 'FoundationBootstrapped',
        data: { boardHash },
        blockNumber: 1,
        blockHash: `0x${'a0'.repeat(32)}`,
        transactionHash: `0x${'b0'.repeat(32)}`,
        logIndex: 0,
      },
    );
    cacheCertifiedBoardNodes(env, bootstrapped.newNodes);
    const applied = applyCertifiedBoardRegistryEvent(
      bootstrapped.state,
      getCertifiedBoardNodeStore(env),
      jurisdiction,
      {
        type: 'EntityRegistered',
        data: { entityId: auditPeerId, entityNumber: BigInt(auditPeerId).toString(), boardHash },
        blockNumber: 2,
        blockHash: `0x${'a1'.repeat(32)}`,
        transactionHash: `0x${'b1'.repeat(32)}`,
        logIndex: 0,
      },
    );
    cacheCertifiedBoardNodes(env, applied.newNodes);
    state.certifiedBoardState = applied.state;
    const disputeHash = createDisputeProofHashWithNonce(
      account.state,
      proofBodyHash,
      { chainId: auditJurisdiction.chainId!, depositoryAddress: auditJurisdiction.depositoryAddress! },
      nonce,
      proposerIsLeft,
    );
    const hanko = buildBoardQuorumHanko({
      entityId: auditPeerId,
      hash: disputeHash,
      validators: [peerWallet.address.toLowerCase()],
      shares: { [peerWallet.address.toLowerCase()]: 1n },
      threshold: 1n,
      privateKeysByAddress: new Map([[peerWallet.address, peerWallet.privateKey]]),
    });
    return { disputeHash, hanko };
  };

  test('non-starter defers pre-timeout finalization when clause-free counter-proof matches initialProofbodyHash', async () => {
    const env = createEmptyEnv('non-starter-defer-same-body');
    env.quietRuntimeLogs = true;
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;

    const state = makeState(auditHubId, auditSignerId, auditJurisdiction, auditPeerId);
    state.timestamp = 900_000;
    state.crontabState = initCrontab();
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    const proof = buildAccountProofBody(account, auditTransformerAddress);
    const signed = signRegisteredPeerDisputeHanko(env, state, account, proof.proofBodyHash, 2, false);
    account.status = 'disputed';
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofHanko = signed.hanko;
    account.counterpartyDisputeHash = signed.disputeHash;
    account.activeDispute = {
      startedByLeft: false,
      initialProofbodyHash: proof.proofBodyHash,
      initialNonce: 1,
      initialProposerIsLeft: false,
      disputeTimeout: 2_000,
      disputeStartTimestamp: 500,
      observedOnChain: true,
      observedBlockNumber: 1,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: ethers.ZeroHash,
    };
    scheduleHook(state.crontabState, {
      id: `dispute-deadline:${auditPeerId}`,
      triggerAt: 900_000,
      type: 'dispute_deadline',
      data: { accountId: auditPeerId },
    });

    const outputs = await executeCrontab(env, { entityId: state.entityId, state }, state.crontabState, {
      manualBroadcastInInput: false,
    });
    expect(outputs).toEqual([]);

    // Each wake writes a frame, so the next one comes exactly at the timeout.
    expect(state.crontabState.hooks.get(`dispute-deadline:${auditPeerId}`)!.triggerAt).toBe(2_000_000);
  });

  test('non-starter still finalizes immediately before timeout when counter-proof changes proofbodyHash', async () => {
    const env = createEmptyEnv('non-starter-immediate-stale-body');
    env.quietRuntimeLogs = true;
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;

    const state = makeState(auditHubId, auditSignerId, auditJurisdiction, auditPeerId);
    state.timestamp = 900_000;
    state.crontabState = initCrontab();
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    const proof = buildAccountProofBody(account, auditTransformerAddress);
    const signed = signRegisteredPeerDisputeHanko(env, state, account, proof.proofBodyHash, 2, false);
    account.status = 'disputed';
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofHanko = signed.hanko;
    account.counterpartyDisputeHash = signed.disputeHash;
    account.activeDispute = {
      startedByLeft: false,
      initialProofbodyHash: entity('aa'),
      initialNonce: 1,
      initialProposerIsLeft: false,
      disputeTimeout: 2_000,
      disputeStartTimestamp: 500,
      observedOnChain: true,
      observedBlockNumber: 1,
      starterInitialArguments: '0x',
      starterCounterArguments: '0x',
      starterCounterProofbodyHash: ethers.ZeroHash,
    };
    scheduleHook(state.crontabState, {
      id: `dispute-deadline:${auditPeerId}`,
      triggerAt: 900_000,
      type: 'dispute_deadline',
      data: { accountId: auditPeerId },
    });

    const outputs = await executeCrontab(env, { entityId: state.entityId, state }, state.crontabState, {
      manualBroadcastInInput: false,
    });
    const txTypes = outputs.flatMap(output => (output.entityTxs ?? []).map(tx => tx.type));
    expect(txTypes).toEqual(['disputeFinalize', 'j_broadcast']);
  });

  // The peer can answer our start with our own proposal that it never acknowledged, and disappear. The freeze dropped
  // that body, so the exit is queued from the event. Our tower can do the same for a wallet that was restored from an
  // older copy. The exit waits for the last reveal window and for the time of the side that did not start.
  test.each([
    { starter: 'the peer', weStart: false },
    { starter: 'us', weStart: true },
  ])('a counter-proof after a start by $starter queues the reveal of its payment, and the exit with a body that our state does not know', async ({ weStart }) => {
    const env = createEmptyEnv('counter-dispute-reveal');
    env.quietRuntimeLogs = true;
    const signerId = registerTestSigner(env, 'counter-dispute-reveal-seed', '1').toLowerCase();
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;

    const state = makeState(auditHubId, signerId, auditJurisdiction, auditPeerId);
    state.timestamp = 120_000;
    const preimage = secret('71');
    const hashlock = hashHtlcSecret(preimage);
    state.paybook.entries.set(hashlock, {
      hashlock,
      secret: preimage,
      tokenId: 1,
      amount: 10n,
      inboundEntity: auditPeerId,
      createdTimestamp: 1_000,
    });
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    const initialProof = buildAccountProofBody(account, auditTransformerAddress);
    const started = await applyJEventRange(state, {
      from: getEntityLeaderState(state).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event: {
        type: 'DisputeStarted',
        blockNumber: 1,
        data: {
          sender: weStart ? auditHubId : auditPeerId,
          counterentity: weStart ? auditPeerId : auditHubId,
          nonce: '1',
          proposerIsLeft: false,
          proofbodyHash: initialProof.proofBodyHash,
          watchSeed: initialProof.proofBodyStruct.watchSeed,
          initialProofbody: initialProof.proofBodyStruct,
          starterInitialArguments: '0x',
          starterCounterArguments: '0x',
          starterCounterProofbodyHash: ethers.ZeroHash,
          disputeTimeout: '140',
          disputeStartTimestamp: '120',
          leftResponseSeconds: '10',
          rightResponseSeconds: '10',
        },
      },
      observedAt: 120_000,
      blockNumber: 1,
      blockHash: entity('91'),
    }, env);
    expect(started.newState.jBatchState?.batch.revealSecrets ?? []).toEqual([]);

    const subcontract = addr('aa');
    const encodedBatch = AbiCoder.defaultAbiCoder().encode([BATCH_ABI], [{
      payment: [{ deltaIndex: 0, amount: { negative: false, magnitude: 10n }, revealedUntilTimestamp: 1_000, hash: hashlock }],
      swap: [], pull: [], loans: [],
    }]);
    const counterProofbody = {
      ...structuredClone(initialProof.proofBodyStruct),
      transformers: [
        { transformerAddress: subcontract, encodedBatch: '0x', allowances: [] },
        { transformerAddress: auditTransformerAddress, encodedBatch, allowances: [] },
      ],
    };
    const registered = await applyJEventRange(started.newState, {
      from: getEntityLeaderState(started.newState).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event: {
        type: 'CounterDisputeRegistered',
        blockNumber: 2,
        data: {
          sender: weStart ? auditPeerId : auditHubId,
          counterentity: weStart ? auditHubId : auditPeerId,
          nonce: '2',
          proposerIsLeft: true,
          proofbodyHash: hashProofBodyStruct(counterProofbody),
          counterProofbody,
        },
      },
      observedAt: 121_000,
      blockNumber: 2,
      blockHash: entity('92'),
    }, env);
    expect(registered.newState.jBatchState?.batch.revealSecrets).toEqual([{ transformer: auditTransformerAddress, secret: preimage }]);
    expect(registered.newState.jBatchState?.batch.disputeFinalizations).toEqual([{
      counterentity: auditPeerId, initialNonce: 1, finalNonce: 2, proposerIsLeft: true,
      initialProofbodyHash: initialProof.proofBodyHash.toLowerCase(), finalProofbody: counterProofbody,
      starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: weStart, cooperative: false,
      submitNotBeforeTimestamp: 1_000 + 1 + 10,
    }]);
  });
});

test('pre-freeze swap fill capture and matching claim nothing for an impossible fill or a foreign clause', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const evaluator = addr('44');
  const offer = {
    offerId: 'zero-give',
    giveTokenId: 1,
    giveTokenDecimals: 6,
    giveAmount: 100n,
    wantTokenId: 2,
    wantTokenDecimals: 6,
    wantAmount: 200n,
    maxFee: 0n,
    minNetReceive: 0n,
    priceTicks: 0n,
    makerIsLeft: false,
    createdHeight: 1,
  };
  const account = {
    state: { swapOffers: new Map(['zero-give', 'zero-want', 'over-give'].map(offerId => [offerId, { ...offer, offerId }])) },
    pendingFrame: {
      accountTxs: [
        { type: 'swap_resolve', data: { offerId: 'zero-give', giveAmount: 0n, wantAmount: 100n } },
        { type: 'swap_resolve', data: { offerId: 'zero-want', giveAmount: 50n, wantAmount: 0n } },
        { type: 'swap_resolve', data: { offerId: 'over-give', giveAmount: 101n, wantAmount: 200n } },
      ],
    },
    mempool: [],
  } as unknown as Parameters<typeof capturePreFreezeSwapFills>[0];
  const candidates = capturePreFreezeSwapFills(account, true);
  expect(candidates).toHaveLength(3);
  expect(candidates.every(item => item.fill.give === 0n && item.fill.want === 0n)).toBe(true);

  const body = {
    watchSeed: entity('33'),
    leftResponseSeconds: 10,
    rightResponseSeconds: 20,
    offdeltas: [encodeInt512(0n), encodeInt512(0n)],
    tokenIds: [1, 2],
    transformers: [
      {
        transformerAddress: evaluator,
        allowances: [],
        encodedBatch: coder.encode(
          [BATCH_ABI],
          [
            {
              payment: [],
              swap: [
                { flags: 0n, addDeltaIndex: 0n, addAmount: 99n, subDeltaIndex: 1n, subAmount: 200n },
                { flags: 0n, addDeltaIndex: 0n, addAmount: 100n, subDeltaIndex: 1n, subAmount: 201n },
              ],
              pull: [],
              loans: [],
            },
          ],
        ),
      },
    ],
  };
  const result = buildStartedExitSwapArguments(
    body,
    evaluator,
    true,
    candidates.map(item => ({ ...item, fill: { give: 50n, want: 100n } })),
  );
  expect(result).toBe('0x');
});
