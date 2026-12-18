import { describe, expect, test } from 'bun:test';
import { AbiCoder, ethers, keccak256 } from 'ethers';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { findExactSignedProofBodyPull } from '../../../account/pull-registry-settlement';
import { executeCrontab, initCrontab, scheduleHook } from '../../../entity/scheduler';
import { earliestDerivedDeadline } from '../../../entity/scheduler/derived-deadlines';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';
import { getEntityLeaderState } from '../../../entity/consensus/leader';
import {
  buildStartedExitSwapArguments,
  capturePreFreezeSwapFills,
  refreshDisputeSecretArguments,
} from '../../../entity/dispute-secret-arguments';
import { readEntityFrameEvents } from '../../../entity/frame-events';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';
import { handleJBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { handleR2C } from '../../../entity/tx/handlers/j-batch/r2c';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import { getJEventJurisdictionRef } from '../../../jurisdiction/machine/event-observation';
import { initJBatch } from '../../../jurisdiction/machine/batch';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import { encodeClauseEvaluatorArgs, wrapTransformerArgs } from '../../../protocol/dispute/arguments';
import { buildAccountProofBody, hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';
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
  openWritableEntityAccounts,
  registerTestSigner,
  secret,
} from '../../helpers/cross-j';

test('N8 secrets follow exact clauses, preserve swap arguments, and ignore unrelated paybook evidence', () => {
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
  const existing = wrapTransformerArgs([encodeClauseEvaluatorArgs([{ give: 123n, want: 456n }], []), '0x', '0x']);
  const readEntry = (hashlock: string) => state.paybook.entries.get(hashlock);
  const refreshed = refreshDisputeSecretArguments(body, existing, readEntry, entity('22'), addr('44'));
  const expected = wrapTransformerArgs([
    encodeClauseEvaluatorArgs([{ give: 123n, want: 456n }], []),
    encodeClauseEvaluatorArgs([], [secrets[1]!]),
    encodeClauseEvaluatorArgs([], [secrets[0]!]),
  ]);
  expect(refreshed).toBe(expected);
  expect(refreshDisputeSecretArguments(body, refreshed, readEntry, entity('22'), addr('44'))).toBe(expected);
  expect(refreshDisputeSecretArguments(body, existing, readEntry, entity('55'), addr('44'))).toBe(existing);
  expect(refreshDisputeSecretArguments(body, existing, readEntry, entity('22'), addr('55'))).toBe(existing);
  state.paybook.entries.get(hashHtlcSecret(secrets[1]!))!.secret = secrets[2];
  expect(refreshDisputeSecretArguments(body, '0x', readEntry, entity('22'), addr('44'))).toBe(
    wrapTransformerArgs(['0x', '0x', encodeClauseEvaluatorArgs([], [secrets[0]!])]),
  );
  // Canonical SwapFill[] + secrets ABI digest.
  expect(keccak256(expected)).toBe('0x3d5b18189c6bdb292146bb5d4ab3c545bfc0916841c5e1a8a0475e99f2d80cbb');
});

test('a broadcast carries a preimage that the same Entity frame learned before it', async () => {
  const [self, counterparty, preimage] = [entity('11'), entity('22'), entity('61')];
  const env = createEmptyEnv('same-frame-secret');
  const jurisdiction = makeJurisdiction('same-frame-secret', 31_337, '21', '22');
  installJurisdictions(env, jurisdiction);
  const state = makeState(self, addr('31'), jurisdiction, counterparty);
  const account = openWritableEntityAccounts(state).getForWrite(counterparty)!;
  const hashlock = hashHtlcSecret(preimage);
  state.paybook.entries.set(hashlock, { hashlock, inboundEntity: counterparty, createdTimestamp: 1 });
  if (!(account.state.locks instanceof PersistentAccountStateMap)) throw new Error('TEST_ACCOUNT_LOCKS_NOT_PERSISTENT');
  account.state.locks = account.state.locks.updated(hashlock, {
    lockId: hashlock, hashlock, timelock: 1_000_000n, revealBeforeHeight: 100, amount: 10n, tokenId: 1,
    senderIsLeft: false, createdHeight: 1, createdTimestamp: 1,
  });
  const proof = buildAccountProofBodyFromJurisdictions(env.state, account);
  state.jBatchState = initJBatch();
  state.jBatchState.batch.disputeFinalizations.push({
    counterentity: counterparty, initialNonce: 1, finalNonce: 1, proposerIsLeft: false, initialProofbodyHash: proof.proofBodyHash,
    finalProofbody: proof.proofBodyStruct, starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
  });
  const slot = createBookIntentProgram().openSlot();
  slot.getPaybookEntryForWrite(state, hashlock)!.secret = preimage;
  const { newState } = await handleJBroadcast(state, { type: 'j_broadcast', data: {} }, env, false, slot);
  expect(newState.jBatchState!.sentBatch!.batch.disputeFinalizations[0]!.otherArguments).toContain(preimage.slice(2));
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
  const { newState } = await handleJBroadcast(state, { type: 'j_broadcast', data: {} }, env);
  expect(newState.jBatchState!.sentBatch!.batch).toEqual({ ...initJBatch().batch, revealSecrets });
  expect(newState.jBatchState!.recoveryBatches).toEqual([aborted]);
});

const auditJurisdiction = makeJurisdiction('audit-dispute-reg', 31_337, '31', '32');
const auditHubId = entity('11');
const auditPeerId = entity('22');
const auditSignerId = addr('41');
const auditTransformerAddress = addr('51');
const auditLockId = `0x${'71'.repeat(32)}`;

describe('audit dispute and HTLC regressions', () => {
  test.each([true, false])('each side reveals a secret on chain once, until the deadline of the payment (we started: %p)', async weStarted => {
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
    account.status = 'disputed';
    account.activeDispute = {
      startedByLeft: weStarted, initialNonce: 1, initialProposerIsLeft: false, jNonce: 0,
      initialProofbodyHash: buildAccountProofBody(account, auditTransformerAddress).proofBodyHash,
      disputeTimeout: 2_000, disputeStartTimestamp: 500, observedOnChain: true, observedBlockNumber: 1,
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: ethers.ZeroHash,
    };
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
    applyKnownHtlcSecret(state, [], [], hashlock, preimage, 5, 'SecretRevealed', program.openSlot());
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

    const wake = await handleScheduledWakeEntityTx(
      env,
      state,
      {
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: auditSignerId,
          dueAt: 120_000,
          jobs: [{ kind: 'hook', id: `htlc-secret-ack:${hashlock}`, dueAt: 120_000 }],
        },
      },
      false,
      createBookIntentProgram().openSlot(),
    );
    expect((wake.approvedEntityTxs ?? []).map(tx => tx.type)).toEqual(['prepareDispute', 'j_broadcast']);
  });

  test('S1-4: DisputeStarted learns HTLC secret published inside starterCounterArguments', async () => {
    const env = createEmptyEnv('s1-4');
    env.quietRuntimeLogs = true;
    const s14SignerId = registerTestSigner(env, 's1-4-seed', '1').toLowerCase();
    installJurisdictions(env, auditJurisdiction);
    const replica = env.state.jReplicas.get(auditJurisdiction.name);
    if (!replica) throw new Error('TEST_J_REPLICA_MISSING');
    replica.contracts.clauseEvaluator = auditTransformerAddress;

    const state = makeState(auditHubId, s14SignerId, auditJurisdiction, auditPeerId);
    state.timestamp = 120_000;
    const preimage = secret('63');
    const hashlock = hashHtlcSecret(preimage);
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 10n,
      inboundEntity: auditPeerId,
      createdTimestamp: 1_000,
    });
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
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
    const proof = buildAccountProofBody(account, auditTransformerAddress);
    const encodedClauseArgs = encodeClauseEvaluatorArgs([], [preimage]);
    const encodedSecretArgs = ethers.AbiCoder.defaultAbiCoder().encode(['bytes[]'], [[encodedClauseArgs]]);
    const event = {
      type: 'DisputeStarted' as const,
      blockNumber: 1,
      data: {
        sender: auditPeerId,
        counterentity: auditHubId,
        nonce: '1',
        proposerIsLeft: false,
        proofbodyHash: proof.proofBodyHash,
        watchSeed: proof.proofBodyStruct.watchSeed,
        initialProofbody: proof.proofBodyStruct,
        starterInitialArguments: '0x',
        starterCounterArguments: encodedSecretArgs,
        starterCounterProofCommitment: ethers.ZeroHash,
        disputeTimeout: '140',
        disputeStartTimestamp: '120',
        leftResponseSeconds: '10',
        rightResponseSeconds: '10',
      },
    };
    const res = await applyJEventRange(state, {
      from: getEntityLeaderState(state).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event,
      observedAt: 120_000,
      blockNumber: 1,
      blockHash: entity('99'),
    }, env);
    expect(res.newState.paybook.entries.get(hashlock)?.secret).toBe(preimage.toLowerCase());
  });

  test('GPT cross-j & R2C: empty transformers decode to undefined while closed accounts refuse R2C', async () => {
    const pull = {
      deadline: 1_000,
      fullHash: entity('aa'),
      partialRoot: entity('bb'),
      signedAmount: 10n,
    };
    const emptyProof = { watchSeed: ethers.ZeroHash, offdeltas: [], transformers: [] };
    expect(findExactSignedProofBodyPull(emptyProof, pull, true, auditTransformerAddress)).toBeUndefined();
    const opaqueOnly = {
      watchSeed: ethers.ZeroHash,
      offdeltas: [],
      transformers: [{ transformerAddress: addr('99'), encodedBatch: '0x' }],
    };
    expect(() => findExactSignedProofBodyPull(opaqueOnly, pull, true, auditTransformerAddress)).toThrow(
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
    const r2c = await handleR2C(env, state, {
      type: 'r2c',
      data: { counterpartyId: auditPeerId, tokenId: 1, amount: 100n },
    });
    expect(r2c.newState.jBatchState?.batch.reserveToCollateral ?? []).toHaveLength(0);
    expect(readEntityFrameEvents(r2c.newState).some(evt => evt.message.includes('disputed'))).toBe(true);
  });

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
    account.status = 'disputed';
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofHanko = '0x01';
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
      starterCounterProofCommitment: ethers.ZeroHash,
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
    account.status = 'disputed';
    account.counterpartyDisputeProofNonce = 2;
    account.counterpartyDisputeProofProposerIsLeft = false;
    account.counterpartyDisputeProofBodyHash = proof.proofBodyHash;
    account.counterpartyDisputeProofHanko = '0x01';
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
      starterCounterProofCommitment: ethers.ZeroHash,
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

  test('CounterDisputeRegistered decodes starterCounterArguments against counterProofbody transformer slots', async () => {
    const env = createEmptyEnv('counter-dispute-secret-slot');
    env.quietRuntimeLogs = true;
    const signerId = registerTestSigner(env, 'counter-dispute-secret-slot-seed', '1').toLowerCase();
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
      tokenId: 1,
      amount: 10n,
      inboundEntity: auditPeerId,
      createdTimestamp: 1_000,
    });
    const account = openWritableEntityAccounts(state).getForWrite(auditPeerId);
    if (!account) throw new Error('TEST_ACCOUNT_MISSING');
    const initialProof = buildAccountProofBody(account, auditTransformerAddress);
    const encodedSlot1 = encodeClauseEvaluatorArgs([], [preimage]);
    const starterCounterArguments = ethers.AbiCoder.defaultAbiCoder().encode(['bytes[]'], [['0x', encodedSlot1]]);
    const started = await applyJEventRange(state, {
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
          proofbodyHash: initialProof.proofBodyHash,
          watchSeed: initialProof.proofBodyStruct.watchSeed,
          initialProofbody: initialProof.proofBodyStruct,
          starterInitialArguments: '0x',
          starterCounterArguments,
          starterCounterProofCommitment: ethers.ZeroHash,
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
    expect(started.newState.paybook.entries.get(hashlock)?.secret).toBeUndefined();

    const subcontract = addr('aa');
    const counterProofbody = {
      ...structuredClone(initialProof.proofBodyStruct),
      transformers: [
        { transformerAddress: subcontract, encodedBatch: '0x', allowances: [] },
        { transformerAddress: auditTransformerAddress, encodedBatch: AbiCoder.defaultAbiCoder().encode([BATCH_ABI], [[[], [], [], []]]), allowances: [] },
      ],
    };
    const registered = await applyJEventRange(started.newState, {
      from: getEntityLeaderState(started.newState).activeValidatorId,
      jurisdictionRef: getJEventJurisdictionRef(auditJurisdiction),
      event: {
        type: 'CounterDisputeRegistered',
        blockNumber: 2,
        data: {
          sender: auditHubId,
          counterentity: auditPeerId,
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
    expect(registered.newState.paybook.entries.get(hashlock)?.secret).toBe(preimage.toLowerCase());
  });
});

test('pre-freeze swap fill capture and matching reject missing or zero quantized amounts', () => {
  const coder = AbiCoder.defaultAbiCoder();
  const evaluator = addr('44');
  const offer = {
    offerId: 'offer-zero',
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
    quantizedGive: 0n,
    quantizedWant: 200n,
  };
  const missingOffer = {
    ...offer,
    offerId: 'offer-missing',
    quantizedGive: undefined as unknown as bigint,
    quantizedWant: undefined as unknown as bigint,
  };
  const account = {
    state: { swapOffers: new Map([['offer-zero', offer], ['offer-missing', missingOffer]]) },
    pendingFrame: {
      accountTxs: [
        { type: 'swap_resolve', data: { offerId: 'offer-zero', executionGiveAmount: 50n, executionWantAmount: 100n } },
        { type: 'swap_resolve', data: { offerId: 'offer-missing', executionGiveAmount: 50n, executionWantAmount: 100n } },
      ],
    },
    mempool: [],
  } as unknown as Parameters<typeof capturePreFreezeSwapFills>[0];
  const candidates = capturePreFreezeSwapFills(account, true);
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
                { flags: 0n, addDeltaIndex: 0n, addAmount: 100n, subDeltaIndex: 1n, subAmount: 200n },
                { flags: 0n, addDeltaIndex: 0n, addAmount: 0n, subDeltaIndex: 1n, subAmount: 200n },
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
