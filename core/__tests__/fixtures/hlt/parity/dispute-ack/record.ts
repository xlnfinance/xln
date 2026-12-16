/** Record a signed maker ACK and an external BrowserVM dispute on the opposing bid. */
import assert from 'node:assert/strict';
import { getJHistoryRegistrationBaseHeight } from '../../../../../jurisdiction/machine/history-consensus';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHtlcTimingProfile } from '../../../../../config/constants';
import { armPaymentSecretAckTimeout } from '../../../../../books/pay/lifecycle';
import { hashHtlcSecret } from '../../../../../protocol/htlc/utils';
import { deliveryAccepted } from '../../../../../protocol/payments/delivery-result';
import { requirePersistentAccountStateMap } from '../../../../../account/state/persistent-state-map';
import { BrowserVMProvider } from '../../../../../jurisdiction/adapter/browservm/browservm-provider';
import { caseDirectory } from './workspace';
import {
  buildRuntimeRecoveryBundle, closeRuntimeDb, closeInfraDb, createEmptyEnv,
  enqueueRuntimeInput, getRuntimeStorageDb, getRuntimeWalDb, hasRuntimeWork,
  processRuntime, readPersistedFrameJournal, readPersistedRuntimeActivityJournal, saveEnvToDB,
} from '../../../../../runtime';
import { applyRuntimeStorageChanges } from '../../../../../runtime/observability/env-events';
import { readHltWalFrames } from '../../../../../scripts/operations/hlt/replay/recording-wal';
import { resolveDbPath } from '../../../../../node/storage/runtime-db-path';
import { exportConcreteCheckpointSource } from '../../../../../node/storage/read/concrete-checkpoint-source';
import { deriveMeshChildSeed } from '../../../../../node/orchestrator/mesh/mesh-seeds';
import { serializeTaggedJson } from '../../../../../protocol/serialization';
import { applyAccountInput, proposeAccountFrame } from '../../../../../account/consensus';
import { isProposedAccountFrame } from '../../../../../account/consensus/result';
import { createAccountConsensusContext } from '../../../../../entity/account/account-consensus-context';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../../../account/crypto';
import { generateLazyEntityId } from '../../../../../entity/factory';
import { signEntityHashes } from '../../../../../hanko/signing';
import { attachHankoWitnessesToState, type HankoWitnessEntry } from '../../../../../entity/consensus/input/hanko-witness';
import { provisionEntityEncryptionKey } from '../../../../../entity/auth/crypto';
import { canonicalEntitySeed } from '../../../../../runtime/registration/entity-creation';
import { deriveEntityEncryptionPrivateKey } from '../../../../../runtime/registration/entity-creation/crypto';
import { makeAccount, makeState, openWritableEntityAccounts, putTestAccountDelta,
  putTestAccountSwapOffer } from '../../../../helpers/cross-j';
import { commitEntityFrameCandidateState } from '../../../../../entity/state-clone';
import { createDefaultDelta } from '../../../../../account/state/delta';
import { buildIndependentMakerTakerPlan } from '../../../../../scripts/operations/hlt/workload/worker-same-plan';
import {
  createOrderbookExtState, DEFAULT_SPREAD_DISTRIBUTION, getBestAsk, getBestBid,
  replaceOrderbookPair, rebuildOrderbookPairIndex,
} from '../../../../../books/swap';
import {
  markWorkingOrderbookOffer, normalizeSwapOfferForOrderbook, buildSwapResolveDataFromOrderbookFill,
} from '../../../../../books/swap/swap-execution';
import { processOrderbookSwaps } from '../../../../../entity/tx/handlers/account/orderbook';
import { hasPendingFrameTokenDebit } from '../../../../../entity/tx/handlers/account/orderbook/same/pass';
import { releasedSamePairs } from '../../../../../entity/tx/handlers/account/orderbook/same/ack-resume';
import type { AccountInput, AccountReplica, AccountTx, SwapOffer } from '../../../../../types/account';
import type { EntityTx } from '../../../../../types/entity-tx';
import { createJAdapter } from '../../../../../jurisdiction/adapter';
import { bindScenarioJReplica, createJReplica, createJurisdictionConfig } from '../../../../../scenarios/harness/boot';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../../../hanko/batch';
import { createEmptyBatch } from '../../../../../jurisdiction/machine/batch';
import { buildAccountProofBodyFromJurisdictions, getAccountStateDomain } from '../../../../../account/consensus/helpers';
import { createDisputeProofHashWithNonce } from '../../../../../protocol/dispute/proof-builder';
import { getMinimumSafeSettlementNonce } from '../../../../../protocol/settlement/operations';
import { accountConsensusWire } from '../../../../../rscore/shadow-wire';

const { root, mode, frames: expectedFrames } = caseDirectory('record');
const out = (file: string, value: unknown) =>
  writeFileSync(join(root, file), serializeTaggedJson(value) + '\n', { mode: 0o600, flag: 'wx' });
const meshSeed = readFileSync(join(root, 'secrets', 'mesh-root.seed'), 'utf8').trim();
assert(/^[0-9a-f]{64}$/.test(meshSeed), 'Invalid synthetic mesh identity');
const seed = deriveMeshChildSeed(meshSeed, 'runtime:h1');
writeFileSync(join(root, 'secrets', 'h1-runtime.seed'), seed + '\n', { mode: 0o600, flag: 'wx' });
const env = createEmptyEnv(seed);
const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
assert.equal(env.runtimeId, runtimeId);
assert.equal(resolveDbPath(env), join(root, 'prod-mesh', 'h1', runtimeId));
env.quietRuntimeLogs = true;
env.scenarioMode = true;
env.state.timestamp = 1_700_000_000_000;
env.runtimeConfig = {
  ...env.runtimeConfig, minFrameDelayMs: 0,
  storage: { enabled: true, materializePeriodFrames: 1, snapshotPeriodFrames: 100, canonicalHashPeriodFrames: 1 },
};
const identity = (label: string) => {
  const key = deriveSignerKeySync(seed, label);
  const signer = deriveSignerAddressSync(seed, label).toLowerCase();
  registerSignerKey(env, signer, key);
  return { signer, key, id: generateLazyEntityId([signer], 1n).toLowerCase() };
};
const hub = identity('h1-hub');
const maker = identity('d2-seller');
const buyer = identity('d2-buyer');
const sign = async (party: typeof hub, hash: string) => {
  const [signature] = await signEntityHashes(env, party.id, party.signer, [hash]);
  assert(signature && signature !== '0x', 'Missing Account signature');
  return signature;
};
const secret = '0x' + '5e'.repeat(32);
const hashlock = hashHtlcSecret(secret);
const price = 25_000_000n;
const chainId = 31337;
// Exercise both the normal ACK deadline and the earlier enforcement reserve.
const timelock = env.state.timestamp + (mode === 'sequential' ? 120_000 : 180_000);
const pairId = '1/2';
const adapter = await createJAdapter({ mode: 'browservm', chainId });

// Initial resting offers and exact bilateral holds from ack-resume.test.ts.
const install = (account: AccountReplica, id: string, tx: EntityTx): SwapOffer => {
  assert(tx.type === 'placeSwapOffer');
  const { counterpartyEntityId, ...terms } = tx.data;
  assert.equal(counterpartyEntityId, hub.id);
  const offer: SwapOffer = {
    ...terms, makerIsLeft: account.state.leftEntity === id,
    createdHeight: 1, priceTicks: price, timeInForce: 0,
    quantizedGive: terms.giveAmount, quantizedWant: terms.wantAmount,
  };
  putTestAccountSwapOffer(account, offer);
  for (const tokenId of [1, 2]) {
    const delta = {
      ...(account.state.deltas.get(tokenId) ?? createDefaultDelta(tokenId)),
      leftCreditLimit: 10n ** 30n, rightCreditLimit: 10n ** 30n,
    };
    if (tokenId === offer.giveTokenId) delta[offer.makerIsLeft ? 'leftHold' : 'rightHold'] += offer.giveAmount;
    putTestAccountDelta(account, delta);
  }
  return offer;
};

const fixture = async () => {
  await adapter.deployStack();
  const j = await bindScenarioJReplica(env, createJReplica(env, 'D2', adapter.addresses.depository), adapter);
  // The test VM is the external chain. Only its authenticated observations
  // cross the Runtime boundary.
  j.stateRoot = null;
  const registry = j.tokenRegistry;
  assert(registry?.length, 'Empty BrowserVM token registry');
  const domain = { chainId, depositoryAddress: adapter.addresses.depository };
  const jurisdiction = createJurisdictionConfig(j.name, domain.depositoryAddress,
    adapter.addresses.entityRegistry, 'browservm://', chainId);
  assert.equal(j.entityRegistryDeploymentBlock, adapter.entityRegistryDeploymentBlock);
  jurisdiction.entityRegistryDeploymentBlock = adapter.entityRegistryDeploymentBlock;
  const state = makeState(hub.id, hub.signer, jurisdiction);
  state.profile = { ...state.profile, name: 'H1', isHub: true, entityKind: 'protocol', sectors: ['finance', 'infrastructure'] };
  state.lastFinalizedJHeight = getJHistoryRegistrationBaseHeight(jurisdiction);
  state.timestamp = env.state.timestamp;
  const a = makeAccount(hub.id, maker.id, domain);
  const peer = makeAccount(maker.id, hub.id, domain);
  const b = makeAccount(hub.id, buyer.id, domain);
  const plan = buildIndependentMakerTakerPlan(hub.id, 'prod-load-0', 20, 1, 10_000_000n, price, price);
  const priorAsk = plan.makerPlans[0]?.offers[18];
  const nextAsk = plan.makerPlans[0]?.offers[19];
  const nextBid = plan.takerPlans[0]?.offers[19];
  assert(priorAsk && nextAsk && nextBid);
  const prior = install(a, maker.id, priorAsk);
  const ask = install(a, maker.id, nextAsk);
  install(peer, maker.id, priorAsk);
  install(peer, maker.id, nextAsk);
  const bid = install(b, buyer.id, nextBid);
  const ext = createOrderbookExtState({
    entityId: hub.id, name: 'Hub', usdQuoteAuthorityEntityId: hub.id, minTradeSize: 0n,
    spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION, referenceTokenId: 2, supportedPairs: [pairId],
  });
  state.orderbookExt = ext;
  const accounts = openWritableEntityAccounts(state);
  accounts.set(maker.id, a);
  accounts.set(buyer.id, b);
  const add = (id: string, account: AccountReplica, offer: SwapOffer) => {
    const { leftEntity: fromEntity, rightEntity: toEntity } = account.state;
    const normalized = normalizeSwapOfferForOrderbook({ ...offer, fromEntity, toEntity }, id);
    const result = processOrderbookSwaps(state, [markWorkingOrderbookOffer(normalized)], { tokenRegistry: registry });
    assert.equal(result.accountTxs.length, 0);
    for (const change of result.bookUpdates) replaceOrderbookPair(ext, change.pairId, change.book);
  };
  add(maker.id, a, ask);
  // Resolve the payment in the swap frame or in a separate proposal
  // immediately following its ACK. Both must win over the secret timeout.
  const payment = { hashlock, inboundEntity: maker.id, secret, amount: 100n, tokenId: 1, createdTimestamp: state.timestamp };
  armPaymentSecretAckTimeout(state, payment);
  state.paybook.entries.set(hashlock, payment);
  for (const side of [a, peer]) {
    const senderIsLeft = side.state.leftEntity === maker.id;
    const delta = side.state.deltas.get(payment.tokenId);
    assert(delta);
    const hold = senderIsLeft ? 'leftHold' : 'rightHold';
    putTestAccountDelta(side, { ...delta, [hold]: delta[hold] + payment.amount });
    side.state.locks = requirePersistentAccountStateMap(side.state.locks, 'locks').updated(hashlock, {
      lockId: hashlock, hashlock, senderIsLeft, tokenId: payment.tokenId, amount: payment.amount,
      createdHeight: 1, createdTimestamp: state.timestamp, timelock: BigInt(timelock), revealBeforeHeight: 1_000,
    });
  }
  const resolve: AccountTx = { type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'secret', secret } };
  a.mempool = [{
    type: 'swap_resolve', data: {
      offerId: prior.offerId,
      ...buildSwapResolveDataFromOrderbookFill(prior, prior.giveAmount, prior.wantAmount, false),
    },
  }];
  if (mode !== 'split') a.mempool.unshift(resolve);
  const proposal = await proposeAccountFrame(createAccountConsensusContext(env), a, state.timestamp, 0);
  assert(isProposedAccountFrame(proposal), 'Missing resolution proposal for ask 19');
  assert(hasPendingFrameTokenDebit(a, ask.wantTokenId));
  add(buyer.id, b, bid);
  const book = ext.books.get(pairId);
  assert(book && book.orders.size === 2 && book.tradeCount === 0);
  assert.equal(getBestBid(book), price);
  assert.equal(getBestAsk(book), price);
  assert.deepEqual([...book.orders.values()].map(o => o.qtyLots), [4000n, 4000n]);

  // Persist the *signed* outbound proposal. Returning a signed clone to the
  // peer alone would leave the concrete Account checkpoint without its Hanko.
  const witness = new Map<string, HankoWitnessEntry>();
  assert(proposal.hashesToSign?.length, 'Missing frame witness requirements');
  for (const item of proposal.hashesToSign) {
    assert(item.type === 'accountFrame' || item.type === 'dispute');
    witness.set(item.hash, {
      type: item.type, hanko: await sign(hub, item.hash), entityHeight: state.height, createdAt: state.timestamp,
    });
  }
  attachHankoWitnessesToState(state, witness, state.height, [maker.id]);
  const signed = state.accounts.get(maker.id)?.pendingAccountInput;
  assert(signed?.proposal.frameHanko && signed.proposal.disputeHanko?.hanko);
  const pendingHash = signed.proposal.frame.stateHash;
  const received = await applyAccountInput(createAccountConsensusContext(env), peer, structuredClone(signed));
  assert(received.ok && received.response?.kind === 'ack', 'Peer rejected signed proposal');
  const ack = structuredClone(received.response);
  assert.equal(ack.ack.frameHash, pendingHash);
  ack.ack.frameHanko = await sign(maker, pendingHash);
  assert(ack.ack.disputeHanko, 'Expected dispute witness for first fill');
  ack.ack.disputeHanko.hanko = await sign(maker, ack.ack.disputeHanko.hash);
  let next: Extract<AccountInput, { kind: 'ack_frame' }> | undefined;
  if (mode === 'split') {
    // ACK for the swap followed by a separately signed secret proposal.
    peer.mempool = [resolve];
    const result = await proposeAccountFrame(createAccountConsensusContext(env), peer, state.timestamp + 1, 0);
    assert(isProposedAccountFrame(result) && result.accountInput.kind === 'ack_frame');
    const { ack: bundled, ...input } = result.accountInput;
    assert.equal(bundled?.frameHash, pendingHash);
    const { frame, disputeHanko } = input.proposal;
    assert.equal(frame.height, 2);
    input.proposal.frameHanko = await sign(maker, frame.stateHash);
    if (disputeHanko) disputeHanko.hanko = await sign(maker, disputeHanko.hash);
    next = input;
  }
  const custody = canonicalEntitySeed(seed);
  state.entityEncryptionPublicKey = provisionEntityEncryptionKey(env, hub.id,
    deriveEntityEncryptionPrivateKey(Buffer.from(custody.slice(2), 'hex'), hub.id));
  assert(env.infrastructure, 'Missing Runtime infrastructure');
  env.infrastructure.observeOnlineEntityIds = ids => new Set(ids.filter(id => id === hub.id || id === maker.id));
  const replies: AccountInput[] = [];
  env.infrastructure.directEntityInputsDispatch = (id, envelope) => {
    assert.equal(id, maker.signer);
    for (const input of envelope.entityInputs) for (const tx of input.entityTxs ?? []) {
      assert(tx.type === 'accountInput');
      replies.push(tx.data);
    }
    return deliveryAccepted();
  };
  env.infrastructure.entityEncryptionSeeds = new Map([[hub.id, custody]]);
  const committed = commitEntityFrameCandidateState(state);
  env.state.eReplicas.set(hub.id + ':' + hub.signer, {
    entityId: hub.id, signerId: hub.signer, state: committed, mempool: [], isProposer: true,
  });
  applyRuntimeStorageChanges(env, [
    { family: 'entity', entityId: hub.id },
    { family: 'account', entityId: hub.id, counterpartyId: maker.id },
    { family: 'account', entityId: hub.id, counterpartyId: buyer.id },
    { family: 'book', entityId: hub.id, pairId },
  ]);
  env.state.height = 1;
  await saveEnvToDB(env, { runtimeTxs: [], entityInputs: [] }, [], new Map());
  return { ack, next, pendingHash, prior, ask, bid, replies, peer };
};

const local = () => {
  const replica = env.state.eReplicas.get(hub.id + ':' + hub.signer);
  assert(replica, 'Hub replica missing');
  return replica.state;
};
const account = (id: string) => {
  const value = local().accounts.get(id);
  assert(value, 'Account missing: ' + id);
  return value;
};

const drain = async (stage: string) => {
  for (let i = 0; i < 32 && hasRuntimeWork(env); i++) {
    const height = env.state.height;
    await processRuntime(env);
    assert(env.state.height > height, 'Runtime made no progress at ' + stage);
  }
  assert(!hasRuntimeWork(env), 'Unfinished work at ' + stage);
};

const snapshot = async () => {
  assert(!env.browserVMState, 'Only authenticated observations may cross into the replay machine');
  assert(!env.pendingNetworkOutputs?.length && !env.pendingOutputs?.length && !env.networkInbox?.length);
  const makerAccount = account(maker.id);
  assert(makerAccount.pendingFrame && makerAccount.currentHeight === 0);
  accountConsensusWire(makerAccount);
  accountConsensusWire(account(buyer.id));
  const checkpoint = await exportConcreteCheckpointSource(env, { getStorageDb: getRuntimeStorageDb, getRuntimeWalDb });
  assert.equal(checkpoint.height, env.state.height);
  const tip = await readPersistedFrameJournal(env, checkpoint.height);
  assert(tip?.canonicalStateHash, 'Base WAL root missing');
  const bundle = buildRuntimeRecoveryBundle(env, {
    kind: 'snapshot', frames: [tip], createdAt: env.state.timestamp,
    signers: [{ index: 1, address: runtimeId, name: 'H1 Runtime' }],
  });
  assert(bundle.checkpointHash);
  out('base.json', bundle);
  out('base.concrete-checkpoint.json', checkpoint);
  return checkpoint;
};

const externalDispute = async () => {
  // Sign the actual bid Account proof, including its swap transformer and clock.
  // The buyer initiates outside H1, so H1 cannot pre-clean the bid through
  // its local prepareDispute path.
  const b = account(buyer.id);
  const proof = buildAccountProofBodyFromJurisdictions(env.state, b);
  const nonce = getMinimumSafeSettlementNonce(b);
  const proposerIsLeft = b.state.leftEntity === hub.id;
  const hash = createDisputeProofHashWithNonce(b.state, proof.proofBodyHash, getAccountStateDomain(b.state), nonce, proposerIsLeft);
  const batch = createEmptyBatch();
  batch.disputeStarts.push({
    counterentity: hub.id, nonce, proposerIsLeft,
    proofbodyHash: proof.proofBodyHash, initialProofbody: proof.proofBodyStruct,
    watchSeed: b.state.watchSeed, sig: buildSingleSignerHanko(hub.id, hash, hub.key),
    starterInitialArguments: '0x', starterCounterArguments: '0x', starterCounterProofCommitment: '0x' + '00'.repeat(32),
  });
  const batchNonce = await adapter.depository.entityNonces(buyer.id);
  const start = prepareSignedBatch(batch, buyer.id, buyer.key, BigInt(chainId), adapter.addresses.depository, batchNonce);
  const vm = adapter.getBrowserVM();
  assert(vm instanceof BrowserVMProvider);
  vm.beginJurisdictionBlock(env.state.timestamp);
  try {
    const receipt = await adapter.processBatch(buyer.id, start.encodedBatch, start.hankoData, start.nextNonce);
    const event = receipt.events.find(e => e.name === 'DisputeStarted');
    assert(event && event.transactionHash && event.blockNumber, 'No DisputeStarted receipt');
    return { hash: proof.proofBodyHash, nonce, block: Number(event.blockNumber), tx: event.transactionHash.toLowerCase() };
  } finally {
    vm.endJurisdictionBlock();
  }
};

const run = async () => {
  const { ack, next, pendingHash, prior, ask, bid, replies, peer } = await fixture();
  adapter.startWatching(env);
  assert(adapter.pollNow);
  await adapter.pollNow();
  await drain('deployment');
  const checkpoint = await snapshot();
  const initial = local();
  const book = initial.orderbookExt?.books.get(pairId);
  assert(book && book.orders.size === 2 && account(buyer.id).status === 'active');
  const rows = [...book.orders].map(([id, order]) => [id, order.qtyLots, order.seq, order.priceTicks]);
  // Scenario Runtime advances by 100ms per frame. Start the external dispute
  // just before the ACK, so its own finalization deadline is still in the future.
  const ackDeadline = initial.paybook.entries.get(hashlock)?.secretAckDeadlineAt;
  assert(ackDeadline);
  const reserveAt = timelock - resolveHtlcTimingProfile(chainId).enforcementReserveMs;
  const dueAt = mode === 'sequential' ? reserveAt : ackDeadline;
  assert(dueAt > env.state.timestamp && dueAt === Math.min(ackDeadline, reserveAt));
  env.state.timestamp = dueAt - 100 * expectedFrames;
  const event = await externalDispute();
  await adapter.stopWatchingAndWait();
  const observed = env.runtimeMempool.runtimeTxs.some(tx => tx.type === 'observeJRange'
    && tx.data.blocks.some(block => block.events.some(e => e.type === 'DisputeStarted'
      && e.transactionHash?.toLowerCase() === event.tx)));
  assert(observed, 'BrowserVM watcher did not admit the dispute receipt');
  const frozen = () => {
    const b = account(buyer.id);
    assert.equal(b.status, 'disputed');
    assert.equal(b.activeDispute?.observedOnChain, true);
    assert.equal(b.activeDispute?.observedBlockNumber, event.block);
    assert.equal(b.activeDispute?.initialProofbodyHash.toLowerCase(), event.hash.toLowerCase());
    assert.equal(b.activeDispute?.initialNonce, event.nonce);
    assert(Number(local().lastFinalizedJHeight) >= event.block);
    assert(b.state.swapOffers.has(bid.offerId));
  };
  if (mode === 'sequential') {
    await drain('dispute');
    frozen();
    assert.equal(account(maker.id).pendingFrame?.stateHash, pendingHash);
  }
  enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: [{
    entityId: hub.id, signerId: hub.signer,
    ...(next && { from: maker.signer, runtimeId, sourceRuntimeFrame: { height: 2, timestamp: next.proposal.frame.timestamp } }),
    entityTxs: (next ? [ack, next] : [ack]).map(data => ({ type: 'accountInput', data })),
  }] });
  await drain('ack');
  frozen();
  const seller = account(maker.id);
  assert.equal(seller.status, 'active');
  assert(!seller.state.locks.has(hashlock) && !local().paybook.entries.has(hashlock));
  assert.equal(seller.currentHeight, next ? 2 : 1);
  assert.equal(seller.currentFrame.stateHash, next?.proposal.frame.stateHash ?? pendingHash);
  assert.deepEqual(local().jBatchState?.batch.disputeStarts ?? [], []);
  assert.equal(replies.length, next ? 1 : 0);
  if (next) {
    const reply = replies[0];
    assert(reply?.kind === 'ack' && reply.ack.frameHash === next.proposal.frame.stateHash);
    assert((await applyAccountInput(createAccountConsensusContext(env), peer, reply)).ok);
    assert.equal(peer.currentFrame.stateHash, seller.currentFrame.stateHash);
  }
  assert(!seller.state.swapOffers.has(prior.offerId));
  assert(seller.state.swapOffers.has(ask.offerId));
  for (const a of [seller, account(buyer.id)]) {
    assert(!a.pendingFrame && a.mempool.length === 0, 'Unexpected follow-up Account leg');
  }
  const ext = local().orderbookExt;
  const final = ext?.books.get(pairId);
  assert(ext && final);
  assert.deepEqual(releasedSamePairs(initial, local(), new Map([[maker.id, pendingHash]])), [pairId]);
  assert.equal(final.tradeCount, 0);
  assert.equal(final.tradeQtySum, 0n);
  assert.equal(final.eventHash, book.eventHash);
  assert.deepEqual([...final.orders].map(([id, order]) => [id, order.qtyLots, order.seq, order.priceTicks]), rows);
  assert.equal(ext.orderPairs.size, 2);
  const rebuilt = rebuildOrderbookPairIndex({ ...ext });
  for (const [id, pairs] of rebuilt) assert.deepEqual([...(ext.orderPairs.get(id) ?? [])], [...pairs]);
  const { frames, runtimeFrameHashes } = await readHltWalFrames(getRuntimeWalDb(env), checkpoint, env.state.height);
  const observations: number[] = [];
  const receipts: number[] = [];
  for (const frame of frames) {
    assert(frame.canonicalStateHash && frame.postStateHash, 'WAL state root missing at ' + frame.height);
    for (const tx of frame.runtimeInput.runtimeTxs) {
      if (tx.type !== 'observeJRange') continue;
      for (const block of tx.data.blocks) for (const e of block.events) {
        if (e.type === 'DisputeStarted' && e.transactionHash?.toLowerCase() === event.tx) observations.push(frame.height);
      }
    }
    for (const input of frame.runtimeInput.entityInputs) for (const tx of input.entityTxs ?? []) {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack' || tx.data.ack.frameHash !== pendingHash) continue;
      assert.equal(tx.data.ack.frameHanko, ack.ack.frameHanko);
      assert.equal(tx.data.ack.disputeHanko?.hanko, ack.ack.disputeHanko?.hanko);
      receipts.push(frame.height);
    }
  }
  assert.equal(frames.length, expectedFrames);
  assert.equal(runtimeFrameHashes.length, expectedFrames);
  assert.deepEqual(observations, [checkpoint.height + 1]);
  assert.deepEqual(receipts, [checkpoint.height + expectedFrames]);
  const last = frames.at(-1);
  assert(last);
  assert.equal(last.timestamp, dueAt);
  if (next) {
    const messages = last.runtimeInput.entityInputs.flatMap(input =>
      (input.entityTxs ?? []).flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []));
    assert.deepEqual(messages, [ack, next], 'WAL must preserve the separate signed ACK and proposal');
  }
  const jobs = last.runtimeInput.entityInputs.flatMap(input =>
    (input.entityTxs ?? []).flatMap(tx => tx.type === 'scheduledWake' ? tx.data.jobs : []));
  assert.deepEqual(jobs.filter(job => job.id === 'htlc-secret-ack:' + hashlock),
    [{ kind: 'hook', id: 'htlc-secret-ack:' + hashlock, dueAt }]);
  const activity = await readPersistedRuntimeActivityJournal(env, last.height);
  const paid = activity?.logs.filter(log => log.message === 'HtlcReceived');
  assert.equal(paid?.length, 1, 'Expected one persisted HTLC receipt');
  assert.equal(paid[0]?.data?.['hashlock'], hashlock);
  assert.equal(paid[0]?.data?.['tokenId'], 1);
  assert.equal(paid[0]?.data?.['amount'], '100');
  const report = {
    dueAt, ackDeadline, reserveAt, hashlock, received: paid.length,
    mode, runtimeId, hub: hub.id, maker: maker.id, buyer: buyer.id, event, pendingHash,
    baseHeight: checkpoint.height, observationHeight: observations[0], ackHeight: receipts[0],
    rows, tradeCount: final.tradeCount, runtimeFrameHashes,
    frames: frames.map(f => ({ height: f.height, canonicalStateHash: f.canonicalStateHash, postStateHash: f.postStateHash })),
  };
  out('scenario.json', report);
};

try {
  await run();
} finally {
  await adapter.stopWatchingAndWait();
  await adapter.close();
  await closeRuntimeDb(env);
  await closeInfraDb(env);
}
process.exit(0);
