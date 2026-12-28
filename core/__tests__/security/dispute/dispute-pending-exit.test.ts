import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { hashHtlcSecret } from '../../../protocol/htlc/utils';
import { initCrontab } from '../../../entity/scheduler';
import { earliestDerivedDeadline } from '../../../entity/scheduler/derived-deadlines';
import { collectDueScheduledWakeJobs } from '../../../runtime/mempool/scheduled-wake';
import { handleScheduledWakeEntityTx } from '../../../entity/tx/handlers/system/scheduled-wake';
import { applyKnownHtlcSecret } from '../../../entity/tx/j-events-htlc';
import { applyBookIntentProgram, createBookIntentProgram } from '../../../entity/books/book-intents';
import { expect, test } from 'bun:test';
import { AbiCoder, Wallet, ZeroHash, keccak256 } from 'ethers';
import { registerSignerKey } from '../../../account/crypto';
import { proposeAccountFrame } from '../../../account/consensus';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { generateLazyEntityId } from '../../../entity/factory';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../hanko/batch';
import { createJAdapter } from '../../../jurisdiction/adapter';
import { rawEventToJEvents } from '../../../jurisdiction/adapter/events/j-event-payloads';
import { createEmptyBatch, encodeJBatch } from '../../../jurisdiction/machine/batch';
import { decodeInt512, encodeInt512 } from '../../../protocol/crypto/abi-money';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';
import { createDisputeProofHashWithNonce, hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import { handleJAbortSentBatch } from '../../../entity/tx/handlers/j-batch/j-abort-sent-batch';
import { handleJBroadcast, nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';
import { applyJEventRange } from '../../helpers/j-history';
import { addr, addReplica, entity, registerTestSigner, installJurisdictions, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../helpers/cross-j';

// Real Depository bytecode, Alice's real Account proposal, Bob's signed start,
// certified event ingress, then only Alice's queued batch. Bob never finalizes.
test.each(['none', 'ingress', 'seal'] as const)('review 2: Alice exits certified N8 with unpublished HTLC secret learned at %s', async secretAt => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    await adapter.deployStack();
    const parties = ['11', '22'].map(byte => {
      const wallet = new Wallet(`0x${byte.repeat(32)}`);
      return { wallet, id: generateLazyEntityId([wallet.address.toLowerCase()], 1n) };
    }).sort((a, b) => a.id.localeCompare(b.id));
    const alice = parties[0]!, bob = parties[1]!;
    const env = createEmptyEnv('pending-exit');
    env.quietRuntimeLogs = true;
    const signer = alice.wallet.address.toLowerCase();
    registerSignerKey(env.runtimeSeed!, signer, new Uint8Array(Buffer.from(alice.wallet.privateKey.slice(2), 'hex')));
    const jurisdiction = { ...makeJurisdiction('pending-exit', 31337, '21', '22'),
      depositoryAddress: adapter.addresses.depository,
      entityRegistryAddress: adapter.addresses.entityRegistry,
    };
    installJurisdictions(env, jurisdiction);
    const state = makeState(alice.id, signer, jurisdiction, bob.id);
    state.timestamp = 120_000;
    state.crontabState = initCrontab();
    const account = openWritableEntityAccounts(state).getForWrite(bob.id)!;
    env.state.jReplicas.get(jurisdiction.name)!.contracts.clauseEvaluator = adapter.addresses.clauseEvaluator;
    const secret = `0x${'61'.repeat(32)}`;
    const hashlock = hashHtlcSecret(secret);
    if (secretAt !== 'none') account.state.locks = account.state.locks.updated(hashlock, {
      lockId: hashlock, hashlock, timelock: 10_000_000n, revealBeforeHeight: 10_000,
      amount: 10n, tokenId: 1, senderIsLeft: false, createdHeight: 1, createdTimestamp: 1000,
    });
    const learnSecret = (target: typeof state) => target.paybook.entries.set(hashlock, {
      hashlock, secret, tokenId: 1, amount: 10n, inboundEntity: bob.id, createdTimestamp: target.timestamp,
      secretAckPending: true, secretAckStartedAt: target.timestamp, secretAckDeadlineAt: target.timestamp + 120_000,
    });
    if (secretAt === 'ingress') learnSecret(state);
    const committed = buildAccountProofBodyFromJurisdictions(env.state, account);
    account.counterpartyDisputeProofNonce = 7;
    account.counterpartyDisputeProofBodyHash = committed.proofBodyHash;
    account.proofHeader.nextProofNonce = 8;
    account.mempool = [{ type: 'direct_payment', data: {
      tokenId: 1, amount: 1n, route: [bob.id], fromEntityId: alice.id, toEntityId: bob.id, deliveryMode: 'direct',
    } }];
    await proposeAccountFrame(createAccountConsensusContext(env), account, state.timestamp);
    const pending = account.pendingAccountInput!.proposal.disputeHanko!;
    const body = { ...committed.proofBodyStruct,
      offdeltas: committed.proofBodyStruct.offdeltas.map(value => encodeInt512(decodeInt512(value) - 1n)),
    };
    expect(pending.proofNonce).toBe(8);
    expect(hashProofBodyStruct(body)).toBe(pending.proofBodyHash);
    addReplica(env, state, signer);

    await adapter.debugFundReserves(alice.id, 1, 100n);
    const fund = createEmptyBatch();
    fund.reserveToCollateral.push({ tokenId: 1, receivingEntity: alice.id, pairs: [{ entity: bob.id, amount: 100n }] });
    const funded = prepareSignedBatch(fund, alice.id, alice.wallet.privateKey, 31337n, adapter.addresses.depository, 0n);
    await adapter.processBatch(alice.id, funded.encodedBatch, funded.hankoData, funded.nextNonce);
    expect(await adapter.getCollateral(alice.id, bob.id, 1)).toBe(100n);

    if (secretAt !== 'none') {
      await adapter.debugFundReserves(bob.id, 1, 100n);
      const bobFund = createEmptyBatch();
      bobFund.reserveToCollateral.push({ tokenId: 1, receivingEntity: bob.id, pairs: [{ entity: alice.id, amount: 100n }] });
      const signed = prepareSignedBatch(bobFund, bob.id, bob.wallet.privateKey, 31337n, adapter.addresses.depository, 0n);
      await adapter.processBatch(bob.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
    }
    const start = createEmptyBatch();
    start.disputeStarts.push({
      counterentity: alice.id, nonce: 8, proposerIsLeft: true,
      proofbodyHash: pending.proofBodyHash, initialProofbody: body, watchSeed: body.watchSeed.toString(),
      sig: buildSingleSignerHanko(alice.id, pending.hash, alice.wallet.privateKey),
      starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofbodyHash: ZeroHash,
    });
    const signedStart = prepareSignedBatch(start, bob.id, bob.wallet.privateKey, 31337n, adapter.addresses.depository, secretAt === 'none' ? 0n : 1n);
    const vm = adapter.getBrowserVM()!;
    vm.beginJurisdictionBlock(100_000);
    const receipt = await adapter.processBatch(bob.id, signedStart.encodedBatch, signedStart.hankoData, signedStart.nextNonce);
    vm.endJurisdictionBlock();
    const raw = receipt.events.find(event => event.name === 'DisputeStarted')!;
    const event = rawEventToJEvents(raw, alice.id)[0]!;
    const result = await applyJEventRange(state, {
      from: signer, jurisdictionRef: jurisdiction.name, event,
      observedAt: 1, blockNumber: 1, blockHash: `0x${'ab'.repeat(32)}`,
    }, env);
    expect(result.newState.accounts.get(bob.id)!.pendingFrame).toBeUndefined();
    const queued = result.newState.jBatchState!;
    const expected = createEmptyBatch();
    expected.disputeFinalizations.push({
      counterentity: bob.id, initialNonce: 8, finalNonce: 8, proposerIsLeft: true,
      initialProofbodyHash: pending.proofBodyHash, finalProofbody: body,
      starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false,
    });
    if (secretAt === 'none') expect(encodeJBatch(queued.batch)).toBe(encodeJBatch(expected));
    expect(queued.batch.disputeFinalizations[0]!.otherArguments).toBe('0x');
    expect(queued.batch.revealSecrets.map(entry => entry.secret)).toEqual(secretAt === 'ingress' ? [secret] : []);
    if (secretAt === 'seal') learnSecret(result.newState);
    queued.entityNonce = Number(funded.nextNonce);
    const mineSent = async () => {
      const { batch } = result.newState.jBatchState!.sentBatch!;
      const at = result.newState.timestamp;
      const signed = prepareSignedBatch(batch, alice.id, alice.wallet.privateKey, 31337n,
        adapter.addresses.depository, BigInt(result.newState.jBatchState!.entityNonce!));
      vm.beginJurisdictionBlock(at);
      const mined = await adapter.processBatch(alice.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
      vm.endJurisdictionBlock();
      return { batch, encoded: signed.encodedBatch, at, nonce: signed.nextNonce, mined };
    };
    const broadcastNext = async (): Promise<void> => {
      for (;;) {
        const due = Math.min(earliestDerivedDeadline(result.newState) ?? Infinity,
          result.newState.crontabState!.hooks.get(`dispute-deadline:${bob.id}`)!.triggerAt);
        result.newState.timestamp = Math.max(result.newState.timestamp, due);
        const at = result.newState.timestamp;
        const wake = await handleScheduledWakeEntityTx(result.newState, {
          type: 'scheduledWake', data: { version: 1, proposerSignerId: signer, dueAt: due,
            jobs: collectDueScheduledWakeJobs(result.newState, at, true) },
        }, env, { bookIntentSlot: createBookIntentProgram().openSlot(), manualBroadcastInInput: false });
        result.newState = wake.newState;
        const broadcastTx = wake.approvedEntityTxs?.find(tx => tx.type === 'j_broadcast');
        if (broadcastTx?.type !== 'j_broadcast') continue;
        const broadcast = await handleJBroadcast(createEntityFrameCandidateState(wake.newState), broadcastTx, env);
        expect(broadcast.jOutputs).toHaveLength(1);
        result.newState = broadcast.newState;
        return;
      }
    };
    if (secretAt !== 'none') {
      // The secret goes out at once, although the exit queued before it waits for the reveal deadline.
      if (result.newState.jBatchState!.batch.revealSecrets.length > 0) {
        const broadcast = await handleJBroadcast(createEntityFrameCandidateState(result.newState), { type: 'j_broadcast', data: {} }, env);
        expect(broadcast.jOutputs).toHaveLength(1);
        result.newState = broadcast.newState;
      } else {
        await broadcastNext();
      }
      const reveal = await mineSent();
      expect(reveal.at).toBeLessThan(10_000_000);
      expect(reveal.batch.revealSecrets.map(entry => entry.secret)).toEqual([secret]);
      expect(reveal.batch.disputeFinalizations).toHaveLength(0);
      const program = createBookIntentProgram();
      applyKnownHtlcSecret(result.newState, [], hashlock, secret, 2, program.openSlot());
      applyBookIntentProgram(result.newState, program);
      delete result.newState.jBatchState!.sentBatch;
      result.newState.jBatchState!.entityNonce = Number(reveal.nonce);
    }
    await broadcastNext();
    if (secretAt === 'none') {
      // The first exit never reaches the chain. It closes Alice's own unacknowledged frame, so state cannot draft it again.
      const abort = { type: 'j_abort_sent_batch', data: { requeueToCurrent: true } } as const;
      result.newState = (await handleJAbortSentBatch(createEntityFrameCandidateState(result.newState), abort, env)).newState;
      result.newState = (await handleJBroadcast(createEntityFrameCandidateState(result.newState), { type: 'j_broadcast', data: {} }, env)).newState;
    }
    const exit = await mineSent();
    expect(exit.batch.revealSecrets).toHaveLength(0);
    expect(exit.batch.disputeFinalizations[0]!.starterArguments).toBe('0x');
    if (secretAt === 'none') expect(exit.encoded).toBe(encodeJBatch(expected));
    else expect(exit.at).toBe(10_000_000);
    expect(exit.mined.events.some(event => event.name === 'DisputeFinalized')).toBe(true);
    expect(await adapter.getCollateral(alice.id, bob.id, 1)).toBe(0n);
    expect(await adapter.getReserves(alice.id, 1)).toBe(secretAt === 'none' ? 99n : 109n);
    expect(await adapter.getReserves(bob.id, 1)).toBe(secretAt === 'none' ? 1n : 91n);
  } finally { await adapter.close(); }
});

test('timed queued exit stays mutable before T while other work can broadcast', () => {
  const batch = createEmptyBatch();
  const exit = { counterentity: `0x${'22'.repeat(32)}`, initialNonce: 8, finalNonce: 8,
    proposerIsLeft: true, initialProofbodyHash: ZeroHash,
    finalProofbody: { watchSeed: `0x${'33'.repeat(32)}`, leftResponseSeconds: 10, rightResponseSeconds: 20,
      offdeltas: [encodeInt512(7n)], tokenIds: [1], transformers: [] },
    starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: false,
    cooperative: false, submitNotBeforeTimestamp: 130 };
  exit.initialProofbodyHash = hashProofBodyStruct(exit.finalProofbody);
  batch.disputeFinalizations.push(exit);
  // Same exact ABI vector is pinned by the Rust Entity ingress regression.
  expect(keccak256(encodeJBatch(batch))).toBe('0xcfc1ff3f5dcbf3cdcb576ef1de18e32e18122c5e7cb19d997482dfc4b2b32fa1');
  batch.reserveToReserve.push({ receivingEntity: `0x${'44'.repeat(32)}`, tokenId: 1, amount: 1n });
  const early = nextBroadcast({ batch }, 129, false)!;
  expect(early.selected.disputeFinalizations).toHaveLength(0);
  expect(early.selected.reserveToReserve).toHaveLength(1);
  expect(early.draft.disputeFinalizations).toEqual([exit]);
  const ready = nextBroadcast({ batch: early.draft }, 130, false)!;
  expect(ready.selected.disputeFinalizations).toEqual([exit]);
  expect(ready.draft.disputeFinalizations).toHaveLength(0);
});

const eventBody = (offdelta: bigint, transformers: { transformerAddress: string; encodedBatch: string; allowances: [] }[] = []) => ({
  watchSeed: entity('33'), leftResponseSeconds: 10, rightResponseSeconds: 20,
  offdeltas: [encodeInt512(offdelta)], tokenIds: [1n], transformers,
});

/** We (left) hold N4 of the peer, and our state is N4. The chain shows a dispute from N3, whose body that state does not have. */
const startedBehindOurProof = async (weStart: boolean, starterCounter = { arguments: '0x', bodyHash: ZeroHash }) => {
  const jurisdiction = makeJurisdiction('answered-exit', 31337, '21', '22');
  const env = createEmptyEnv('answered-exit');
  env.quietRuntimeLogs = true;
  installJurisdictions(env, jurisdiction);
  env.state.jReplicas.get(jurisdiction.name)!.contracts.clauseEvaluator = addr('44');
  const us = entity('11'), peer = entity('22');
  const signer = registerTestSigner(env, 'answered-exit', '1').toLowerCase();
  const state = makeState(us, signer, jurisdiction, peer);
  state.timestamp = 101_000;
  const account = openWritableEntityAccounts(state).getForWrite(peer)!;
  account.state.disputeConfig = { leftResponseSeconds: 10, rightResponseSeconds: 20 };
  // An open payment: without one the wallet closes with N4 at once and queues no answer.
  const hashlock = entity('61');
  account.state.locks = account.state.locks.updated(hashlock, {
    lockId: hashlock, hashlock, timelock: 1_000_000n, revealBeforeHeight: 1_000,
    amount: 10n, tokenId: 1, senderIsLeft: false, createdHeight: 1, createdTimestamp: 1_000,
  });
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account);
  account.counterpartyDisputeProofBodyHash = proofBodyHash;
  account.counterpartyDisputeProofNonce = 4;
  account.counterpartyDisputeProofProposerIsLeft = true;
  account.counterpartyDisputeHash = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, 4, true);
  account.counterpartyDisputeProofHanko = `0x${'99'.repeat(65)}`;
  const apply = async (from: typeof state, blockNumber: number, event: Parameters<typeof applyJEventRange>[1]['event']) =>
    (await applyJEventRange(from, {
      from: signer, jurisdictionRef: jurisdiction.name, event, observedAt: 101_000, blockNumber, blockHash: entity(`9${blockNumber}`),
    }, env)).newState;
  const initialProofbody = eventBody(7n);
  const started = await apply(state, 1, { type: 'DisputeStarted', blockNumber: 1, data: {
    sender: weStart ? us : peer, counterentity: weStart ? peer : us, nonce: '3', proposerIsLeft: false,
    proofbodyHash: hashProofBodyStruct(initialProofbody), watchSeed: initialProofbody.watchSeed, initialProofbody,
    starterInitialArguments: '0x', starterCounterArguments: starterCounter.arguments, starterCounterProofbodyHash: starterCounter.bodyHash,
    disputeTimeout: '130', disputeStartTimestamp: '100', leftResponseSeconds: '10', rightResponseSeconds: '20',
  } });
  return { us, peer, apply, started, initialProofbody };
};

// The peer starts with an old state, so our answer and the exit with the old body are queued. Another device of ours
// answers first with a state that this wallet does not know, and then everybody else disappears.
test('an unknown answer replaces the queued answer and the exit with the started body', async () => {
  const swap = { flags: 0n, addDeltaIndex: 0n, addAmount: 100n, subDeltaIndex: 0n, subAmount: 200n };
  const answer = eventBody(8n, [{ transformerAddress: addr('44'), allowances: [],
    encodedBatch: AbiCoder.defaultAbiCoder().encode([BATCH_ABI], [{ payment: [], swap: [swap], pull: [], loans: [] }]) }]);
  const answerHash = hashProofBodyStruct(answer);
  const { us, peer, apply, started, initialProofbody } = await startedBehindOurProof(false, { arguments: '0x1234', bodyHash: answerHash });
  expect(started.jBatchState!.batch.counterDisputes.map(({ counterNonce }) => counterNonce)).toEqual([4]);
  expect(started.jBatchState!.batch.disputeFinalizations.map(({ finalProofbody }) => finalProofbody)).toEqual([initialProofbody]);
  const answered = await apply(started, 2, { type: 'CounterDisputeRegistered', blockNumber: 2, data: {
    sender: us, counterentity: peer, nonce: '5', proposerIsLeft: true, proofbodyHash: answerHash, counterProofbody: answer,
  } });
  const { batch } = answered.jBatchState!;
  const expected = createEmptyBatch();
  expected.disputeFinalizations.push({
    counterentity: peer, initialNonce: 3, finalNonce: 5, proposerIsLeft: true,
    initialProofbodyHash: hashProofBodyStruct(initialProofbody), finalProofbody: answer,
    starterArguments: '0x1234', otherArguments: '0x', sig: '0x', startedByLeft: false, cooperative: false, submitNotBeforeTimestamp: 140,
  });
  expect(batch).toEqual(expected);
  // Same exact ABI vector is pinned by the Rust Entity ingress regression.
  expect(keccak256(encodeJBatch(batch))).toBe('0x4201b48bc49b26e0d6554228684f24102b9b79b00850afbd4fff859e84a23d94');
  expect(answered.crontabState!.hooks.get(`dispute-deadline:${peer}`)!.triggerAt).toBe(101_001);
});

// A batch of ours that was dropped can leave the mark `finalizeQueued` behind, with nothing queued and no wake.
test('the exit after an unknown answer asks for its own wake', async () => {
  const { us, peer, apply, started } = await startedBehindOurProof(false);
  started.jBatchState!.batch = createEmptyBatch();
  started.crontabState!.hooks.delete(`dispute-deadline:${peer}`);
  const account = openWritableEntityAccounts(started).getForWrite(peer)!;
  account.activeDispute = { ...account.activeDispute!, finalizeQueued: true };
  const answer = eventBody(8n);
  const answered = await apply(started, 2, { type: 'CounterDisputeRegistered', blockNumber: 2, data: {
    sender: us, counterentity: peer, nonce: '5', proposerIsLeft: true, proofbodyHash: hashProofBodyStruct(answer), counterProofbody: answer,
  } });
  expect(answered.jBatchState!.batch.disputeFinalizations).toHaveLength(1);
  expect(answered.crontabState!.hooks.get(`dispute-deadline:${peer}`)?.triggerAt).toBe(101_001);
});

// Only the side that did not start may answer, so a stronger proof of the peer is no way out of our own dispute.
test('a restored starter closes its unknown start although it holds a stronger proof of the peer', async () => {
  const { started, initialProofbody } = await startedBehindOurProof(true);
  const { batch } = started.jBatchState!;
  expect(batch.counterDisputes).toEqual([]);
  expect(batch.disputeFinalizations.map(exit => [exit.finalNonce, exit.finalProofbody, exit.submitNotBeforeTimestamp]))
    .toEqual([[3, initialProofbody, 150]]);
});
