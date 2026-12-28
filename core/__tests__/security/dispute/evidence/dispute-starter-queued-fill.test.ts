import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { expect, test } from 'bun:test';
import { Wallet, ZeroHash } from 'ethers';
import vectors from '../../../rscore/starter-arguments-vectors.json';
import { registerSignerKey } from '../../../../account/crypto';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { proposeAccountFrame } from '../../../../account/consensus';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import { canonicalAccountJClaimTx } from '../../../../account/j-claims/pending';
import { replaceLocalDisputeDraft } from '../../../../account/consensus/dispute/hanko';
import { openAccountProposal } from '../../../../account/consensus/dispute/policy';
import { createDefaultDelta } from '../../../../account/state/delta';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { ACCOUNT_WORK_PENDING, classifyAccountWork } from '../../../../entity/account/account-work-flags';
import { accountAfterOwnProposal } from '../../../../entity/dispute-arguments';
import { generateLazyEntityId } from '../../../../entity/factory';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import { initCrontab } from '../../../../entity/scheduler';
import { handlePrepareDispute } from '../../../../entity/tx/handlers/dispute';
import { buildSettlementHankoDraft } from '../../../../entity/tx/handlers/payments/settle';
import { safeStringify } from '../../../../protocol/serialization';
import { compileOps } from '../../../../protocol/settlement/operations';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../../hanko/batch';
import { signEntityHashes } from '../../../../hanko/signing';
import { createJAdapter } from '../../../../jurisdiction/adapter';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import { starterArgumentsFor } from '../../../../protocol/dispute/dispute-hash';
import { createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { decodeValidatedBuffer, encodeBuffer } from '../../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../../node/storage/schema/authoritative-schema';
import { createEmptyEnv } from '../../../../runtime';
import type { AccountTx } from '../../../../types/account';
import { addReplica, installJurisdictions, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../../helpers/cross-j';
import { accountOf, deliver, openNet, propose, pay, START, storedAccount } from '../../../helpers/consensus/entity-net';
import { swapResolveTx } from '../../../helpers/consensus/swap-resolve';
import { applyFinalizedAccountJEvents } from '../../../helpers/jurisdiction/account-j-finality';

/** A real chain, the hub (LEFT) and Bob. Bob signed the state as proof 7, the hub acknowledged it as proof 8. */
const openHubAndBob = async (offerIds: readonly string[]) => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  await adapter.deployStack();
  const [hub, bob] = ['11', '22'].map(byte => {
    const wallet = new Wallet(`0x${byte.repeat(32)}`);
    return { wallet, id: generateLazyEntityId([wallet.address.toLowerCase()], 1n) };
  }).sort((a, b) => a.id.localeCompare(b.id)) as [{ wallet: Wallet; id: string }, { wallet: Wallet; id: string }];
  const { depository, entityRegistry, clauseEvaluator } = adapter.addresses;
  const submit = async (party: typeof hub, batch: ReturnType<typeof createEmptyBatch>, nonce: bigint) => {
    const signed = prepareSignedBatch(batch, party.id, party.wallet.privateKey, 31337n, depository, nonce);
    return adapter.processBatch(party.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
  };
  // Hub owns 100 of token 2 in the Account, Bob owns 100 of token 1.
  for (const [party, peer, tokenId] of [[hub, bob, 2], [bob, hub, 1]] as const) {
    await adapter.debugFundReserves(party.id, tokenId, 100n);
    const fund = createEmptyBatch();
    fund.reserveToCollateral.push({ tokenId, receivingEntity: party.id, pairs: [{ entity: peer.id, amount: 100n }] });
    await submit(party, fund, 0n);
  }

  const env = createEmptyEnv('starter-queued-fill');
  env.quietRuntimeLogs = true;
  for (const { wallet } of [hub, bob]) {
    registerSignerKey(env.runtimeSeed!, wallet.address.toLowerCase(), new Uint8Array(Buffer.from(wallet.privateKey.slice(2), 'hex')));
  }
  const signer = hub.wallet.address.toLowerCase();
  const jurisdiction = { ...makeJurisdiction('starter-queued-fill', 31337, '21', '22'),
    depositoryAddress: depository, entityRegistryAddress: entityRegistry };
  installJurisdictions(env, jurisdiction);
  env.state.jReplicas.get(jurisdiction.name)!.contracts.clauseEvaluator = clauseEvaluator;
  const state = makeState(hub.id, signer, jurisdiction, bob.id);
  state.timestamp = 120_000;
  state.crontabState = initCrontab();
  addReplica(env, state, signer);
  const account = openWritableEntityAccounts(state).getForWrite(bob.id)!;
  account.state.deltas = account.state.deltas
    .updated(1, { ...account.state.deltas.get(1)!, collateral: 100n, rightHold: 50n * BigInt(offerIds.length) })
    .updated(2, { ...createDefaultDelta(2), collateral: 100n, ondelta: 100n });
  for (const offerId of offerIds) account.state.swapOffers = account.state.swapOffers.updated(offerId, {
    offerId, giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 50n, wantTokenId: 2, wantTokenDecimals: 6,
    wantAmount: 60n, maxFee: 0n, minNetReceive: 0n, priceTicks: 12_000n, makerIsLeft: false, createdHeight: 1,
  });
  const domain = { chainId: 31337n, depositoryAddress: depository };
  const signedN = buildAccountProofBodyFromJurisdictions(env.state, account);
  const hashN = createDisputeProofHashWithNonce(account.state, signedN.proofBodyHash, domain, 7, false);
  account.counterpartyDisputeProofNonce = 7;
  account.counterpartyDisputeProofBodyHash = signedN.proofBodyHash;
  account.counterpartyDisputeHash = hashN;
  account.counterpartyDisputeProofProposerIsLeft = false;
  [account.counterpartyDisputeProofHanko] = await signEntityHashes(env, bob.id, bob.wallet.address.toLowerCase(), [hashN]);
  const ackHash = createDisputeProofHashWithNonce(account.state, signedN.proofBodyHash, domain, 8, false);
  replaceLocalDisputeDraft(account, { proofNonce: 8, hash: ackHash, proofBodyHash: signedN.proofBodyHash, proposerIsLeft: false });
  account.proofHeader.nextProofNonce = 9;
  const resolve = swapResolveTx({ offerId: 'order', giveTokenId: 1, wantTokenId: 2, giveAmount: 50n }, { giveAmount: 50n, wantAmount: 60n });
  return { adapter, hub, bob, submit, env, jurisdiction, state, account, domain, signedN, hashN, ackHash, resolve };
};

// The hub fills Bob's order, then Bob goes silent and the hub starts a dispute on Bob's proof 7. Bob
// answers with any proof he holds: 7 itself, 8 = the hub's ACK of the same state, 9 = the frame that the
// hub proposed and Bob never acknowledged, 10 = the hub's refusal of another frame of Bob.
// The fill must survive every answer, and it must count once.
type Fill = 'behind the frame' | 'behind a one-sided J claim' | 'inside the frame' | 'during preparation' | 'one of two equal orders';
const fills: Fill[] = ['behind the frame', 'behind a one-sided J claim', 'inside the frame', 'during preparation', 'one of two equal orders'];
test.each<[number, Fill, 'with' | 'without']>([
  ...fills.flatMap(fill => [7, 8, 9].map((answer): [number, Fill, 'without'] => [answer, fill, 'without'])),
  [9, 'behind the frame', 'with'],
  [10, 'behind the frame', 'with'],
])('the peer answers with proof %i and keeps a fill %s, %s a refusal above the frame', async (answer, fill, refusal) => {
  const { adapter, hub, bob, submit, env, state, account, domain, signedN, hashN, ackHash, resolve } =
    await openHubAndBob(fill === 'one of two equal orders' ? ['another', 'order'] : ['order']);
  try {
    account.mempool = [{ type: 'direct_payment', data: {
      tokenId: 1, amount: 1n, route: [bob.id], fromEntityId: hub.id, toEntityId: bob.id, deliveryMode: 'direct',
    } }];
    const claims = fill === 'behind a one-sided J claim';
    if (claims) account.mempool = [canonicalAccountJClaimTx({ type: 'j_event_claim', data: {
      jHeight: 10, jBlockHash: `0x${'10'.repeat(32)}`, events: [{ type: 'AccountSettled', data: {
        leftEntity: hub.id, rightEntity: bob.id, tokenId: 1, leftReserve: '0', rightReserve: '0',
        collateral: '100', ondelta: '0', nonce: 0,
      } }],
    } })];
    if (fill === 'inside the frame') account.mempool.push(resolve);
    await proposeAccountFrame(createAccountConsensusContext(env), account, state.timestamp);
    const sent = account.pendingAccountInput!.proposal.disputeHanko!;
    expect(sent.proofNonce).toBe(9);
    const signedNext = buildAccountProofBodyFromJurisdictions(env.state, (await accountAfterOwnProposal(account, createAccountConsensusContext(env)))!);
    expect(signedNext.proofBodyHash).toBe(sent.proofBodyHash);
    const waits = fill === 'during preparation';
    if (!waits && fill !== 'inside the frame') account.mempool.push(resolve);
    const refusalHash = createDisputeProofHashWithNonce(account.state, signedN.proofBodyHash, domain, 10, true);
    if (refusal === 'with') replaceLocalDisputeDraft(account, { proofNonce: 10, hash: refusalHash, proofBodyHash: signedN.proofBodyHash, proposerIsLeft: true });

    const prepare = { type: 'prepareDispute' as const, data: { counterpartyEntityId: bob.id, minCooldownMs: waits ? 1_000 : 0 } };
    let prepared = await handlePrepareDispute(createEntityFrameCandidateState(state), prepare, env, { storageChanges: [] });
    if (waits) {
      // The frozen proposal is evidence only: it survives a restart, but it is not sent again and nobody waits for it.
      const frozen = prepared.newState.accounts.get(bob.id)!;
      expect(prepared.newState.jBatchState?.batch.disputeStarts ?? []).toEqual([]);
      expect(frozen.pendingAccountInput!.proposal.disputeHanko).toEqual(sent);
      expect(openAccountProposal(frozen)).toBeUndefined();
      expect(classifyAccountWork(hub.id, bob.id, frozen) & ACCOUNT_WORK_PENDING).toBe(0);
      const restored = hydrateAccountDocFromStorage(decodeValidatedBuffer(
        encodeBuffer(projectPortableAccountDoc(frozen)), validateStorageAccountDocValue,
      ));
      restored.mempool.push(resolve);
      openWritableEntityAccounts(prepared.newState).set(bob.id, restored);
      prepared.newState.timestamp += 1_000;
      prepared = await handlePrepareDispute(createEntityFrameCandidateState(prepared.newState), prepare, env, { storageChanges: [] });
    }
    const disputed = prepared.newState.accounts.get(bob.id)!;
    expect(disputed.status).toBe('disputed');
    expect(disputed.pendingFrame ?? disputed.pendingAccountInput).toBeUndefined();
    expect(disputed.mempool).toEqual([]);
    const start = prepared.newState.jBatchState?.batch.disputeStarts[0];
    if (!start) throw new Error(readEntityFrameEventMessages(prepared.newState).join('\n'));
    expect(start.nonce).toBe(7);
    expect(start.starterInitialArguments).not.toBe('0x');
    const vm = adapter.getBrowserVM()!;
    vm.beginJurisdictionBlock(120_000);
    await submit(hub, prepared.newState.jBatchState!.batch, 1n);
    vm.endJurisdictionBlock();

    // Bob cannot choose the starter's arguments. Only a proposal with another body needs its own, and only while the
    // fill is behind it. A one-sided J claim changes no body.
    const next = answer === 9;
    const newBody = !claims;
    expect(sent.proofBodyHash !== signedN.proofBodyHash).toBe(newBody);
    const newer = answer > 7;
    const proposerIsLeft = answer > 8;
    const answered = createDisputeProofHashWithNonce(account.state,
      next ? sent.proofBodyHash : signedN.proofBodyHash, domain, answer, proposerIsLeft);
    expect(answered).toBe({ 7: hashN, 8: ackHash, 9: sent.hash, 10: refusalHash }[answer]!);
    expect(start.starterCounterProofbodyHash).toBe(
      fill === 'inside the frame' || !newBody ? ZeroHash : sent.proofBodyHash);
    const exit = createEmptyBatch();
    exit.disputeFinalizations.push({
      counterentity: hub.id, initialNonce: 7, finalNonce: answer, proposerIsLeft,
      initialProofbodyHash: start.proofbodyHash,
      finalProofbody: next ? signedNext.proofBodyStruct : start.initialProofbody,
      starterArguments: next && newBody ? start.starterCounterArguments : start.starterInitialArguments,
      otherArguments: '0x', sig: newer ? buildSingleSignerHanko(hub.id, answered, hub.wallet.privateKey) : '0x',
      startedByLeft: true, cooperative: false,
    });
    vm.beginJurisdictionBlock(121_000);
    const closed = await submit(bob, exit, 1n);
    vm.endJurisdictionBlock();
    expect(closed.events.some(event => event.name === 'DisputeFinalized')).toBe(true);
    const paid = next && !claims ? 1n : 0n;
    expect(await adapter.getReserves(hub.id, 1)).toBe(50n - paid);
    expect(await adapter.getReserves(hub.id, 2)).toBe(40n);
    expect(await adapter.getReserves(bob.id, 2)).toBe(60n);
  } finally { await adapter.close(); }
});

// The hub signs a settlement Hanko in a frame that Bob never acknowledges, and the chain moves beside that open frame.
// Bob can mine a settlement only when the hub released it, and it is released only over Bob's own proof of the state
// behind it. From then on no frame changes the body, and the chain refuses the open proposal. Before that Bob can only
// add collateral. A frame that changes the body and carries a settlement Hanko then holds the fill of another order.
test.each(['mines the settlement', 'adds collateral'] as const)('Bob %s behind our open settlement frame, and the fill still counts', async move => {
  const { adapter, hub, bob, submit, env, jurisdiction, state, account, domain, resolve } = await openHubAndBob(['another', 'order']);
  try {
    const mines = move === 'mines the settlement';
    const context = createAccountConsensusContext(env);
    const apply = async (target: typeof account, tx: AccountTx, byLeft: boolean) => {
      const applied = await applyAccountTxToMutableReplica(target, tx, byLeft, 120_000, 0, { consensusContext: context });
      if (!applied.ok) throw new Error(safeStringify(applied));
    };
    const signStep = async (from: typeof account, party: typeof hub, partyState: typeof state, peerId: string) => {
      const { tx, hashesToSign } = buildSettlementHankoDraft(from, partyState, peerId, env);
      if (tx.data.kind !== 'hanko') throw new Error('TEST_HANKO_STEP');
      const hankos = await signEntityHashes(env, party.id, party.wallet.address.toLowerCase(), hashesToSign.map(({ hash }) => hash));
      hashesToSign.forEach(({ type }, index) => {
        if (tx.data.kind !== 'hanko') return;
        if (type === 'settlement') tx.data.settlementHanko = hankos[index]!; else tx.data.postProof.hanko = hankos[index]!;
      });
      return tx;
    };
    await apply(account, { type: 'settle_transition', data: {
      kind: 'upsert', revision: 1, ops: [{ type: 'c2r', tokenId: 1, amount: 10n }], executorIsLeft: false,
    } }, false);
    const another = swapResolveTx({ offerId: 'another', giveTokenId: 1, wantTokenId: 2, giveAmount: 50n }, { giveAmount: 50n, wantAmount: 60n });
    const bobState = makeState(bob.id, bob.wallet.address.toLowerCase(), jurisdiction, hub.id);
    // Bob executes. The hub releases the settlement only after it holds Bob's proof of the state behind it.
    if (mines) await apply(account, await signStep(account, bob, bobState, hub.id), false);
    const before = forkAccountReplicaShell(account);
    if (!mines) await apply(before, another, true);
    const step = await signStep(before, hub, state, bob.id);
    account.mempool = mines ? [step] : [another, step];
    await proposeAccountFrame(createAccountConsensusContext(env), account, state.timestamp);
    const sent = account.pendingAccountInput!.proposal.disputeHanko!;
    expect(account.pendingFrame!.accountTxs).toHaveLength(mines ? 1 : 2);
    const signedNext = buildAccountProofBodyFromJurisdictions(env.state, (await accountAfterOwnProposal(account, createAccountConsensusContext(env)))!);

    const move1 = createEmptyBatch();
    if (mines) {
      const { diffs, forgiveDebts } = compileOps(account.state.settlementWorkspace!.ops, false);
      if (step.data.kind !== 'hanko') throw new Error('TEST_HANKO_STEP');
      move1.settlements.push({ leftEntity: hub.id, rightEntity: bob.id, diffs, forgiveDebts, sig: step.data.settlementHanko!, nonce: step.data.settlementNonce });
    } else {
      await adapter.debugFundReserves(bob.id, 1, 5n);
      move1.reserveToCollateral.push({ tokenId: 1, receivingEntity: bob.id, pairs: [{ entity: hub.id, amount: 5n }] });
    }
    await submit(bob, move1, 1n);
    const collateral = mines ? 90n : 105n;
    expect(await adapter.getCollateral(hub.id, bob.id, 1)).toBe(collateral);
    // The hub has 40 of token 2 left after the fill in its frame.
    const behind = mines ? resolve : swapResolveTx({ offerId: 'order', giveTokenId: 1, wantTokenId: 2, giveAmount: 50n }, { giveAmount: 25n, wantAmount: 30n });
    account.mempool = [behind, canonicalAccountJClaimTx({ type: 'j_event_claim', data: {
      jHeight: 10, jBlockHash: `0x${'10'.repeat(32)}`, events: [{ type: 'AccountSettled', data: {
        leftEntity: hub.id, rightEntity: bob.id, tokenId: 1, leftReserve: '0', rightReserve: '0',
        collateral: String(collateral), ondelta: '0', nonce: mines ? 9 : 0,
      } }],
    } })];

    const prepared = await handlePrepareDispute(createEntityFrameCandidateState(state), { type: 'prepareDispute', data: { counterpartyEntityId: bob.id, minCooldownMs: 0 } }, env, { storageChanges: [] });
    const start = prepared.newState.jBatchState?.batch.disputeStarts[0];
    if (!start) throw new Error(readEntityFrameEventMessages(prepared.newState).join('\n'));
    expect([start.nonce, start.starterCounterProofbodyHash === ZeroHash]).toEqual(mines ? [sent.proofNonce + 1, true] : [7, false]);
    if (!mines) expect(start.starterCounterProofbodyHash).toBe(sent.proofBodyHash);
    const vm = adapter.getBrowserVM()!;
    vm.beginJurisdictionBlock(120_000);
    await submit(hub, prepared.newState.jBatchState!.batch, 1n);
    vm.endJurisdictionBlock();
    const answered = createDisputeProofHashWithNonce(account.state, sent.proofBodyHash, domain, sent.proofNonce, sent.proposerIsLeft);
    const answer = (nonce: number, sig: string) => {
      const exit = createEmptyBatch();
      exit.disputeFinalizations.push({
        counterentity: hub.id, initialNonce: start.nonce, finalNonce: nonce, proposerIsLeft: nonce === start.nonce ? start.proposerIsLeft : sent.proposerIsLeft,
        initialProofbodyHash: start.proofbodyHash, finalProofbody: signedNext.proofBodyStruct,
        starterArguments: starterArgumentsFor({ ...start, initialProofbodyHash: start.proofbodyHash }, sent.proofBodyHash),
        otherArguments: '0x', sig, startedByLeft: true, cooperative: false,
      });
      vm.beginJurisdictionBlock(121_000);
      return submit(bob, exit, 2n).finally(() => vm.endJurisdictionBlock());
    };
    const proposal = () => answer(sent.proofNonce, buildSingleSignerHanko(hub.id, answered, hub.wallet.privateKey));
    if (mines) await expect(proposal()).rejects.toThrow('E2');
    const closed = await (mines ? answer(start.nonce, '0x') : proposal());
    expect(closed.events.some(event => event.name === 'DisputeFinalized')).toBe(true);
    const money = async (id: string) => [await adapter.getReserves(id, 1), await adapter.getReserves(id, 2)];
    // Bob withdrew 10 or added 5. The hub has its fill behind the frame, and the fill of 50 for 60 that was in the frame.
    expect([await money(hub.id), await money(bob.id)]).toEqual(mines ? [[50n, 40n], [50n, 60n]] : [[75n, 10n], [30n, 90n]]);
  } finally { await adapter.close(); }
});

// The Court test and Rust read the same file.
test.each(vectors.cases)('$name takes $takes', ({ final, named, takes }) => {
  const hashOf = (body: string): string => `0x${{ initial: '01', newer: '02', third: '03' }[body]!.repeat(32)}`;
  expect(starterArgumentsFor({
    initialProofbodyHash: hashOf(vectors.started.body),
    starterInitialArguments: '0x11',
    starterCounterArguments: named ? '0x22' : '0x',
    starterCounterProofbodyHash: named ? hashOf(named) : ZeroHash,
  }, hashOf(final.body)))
    .toBe({ initial: '0x11', counter: '0x22', none: '0x' }[takes]!);
});

// INVARIANT: chain finality changes collateral, ondelta and the chain nonce, and a ProofBody holds none of them. So
// whatever the chain reports after we signed a proposal, the start can rebuild its body.
test.each([
  { event: 'a deposit', tokenId: 1, collateral: 50_000n, nonce: 0 },
  { event: 'a withdrawal', tokenId: 1, collateral: 30_000n, nonce: 1 },
  // Anyone can put money of any token into any Account. A new row would add a token to every signed body.
  { event: 'a deposit of a token that this Account does not hold', tokenId: 7, collateral: 50_000n, nonce: 0 },
])('$event after we signed leaves the body of our open proposal as it was', async ({ tokenId, collateral, nonce }) => {
  const net = await openNet(true);
  const { env, hub, user } = net;
  await pay(net, hub, user, 5n, START + 1);
  const signed = accountOf(hub, user).pendingAccountInput!.proposal.disputeHanko!;
  const { leftEntity, rightEntity } = accountOf(hub, user).state;
  const settled = { type: 'AccountSettled' as const, data: {
    leftEntity, rightEntity, tokenId, leftReserve: '0', rightReserve: '0', collateral: String(collateral), ondelta: '20000', nonce,
  } };
  const rebuiltHash = async (account = storedAccount(hub, user)): Promise<string> =>
    buildAccountProofBodyFromJurisdictions(env.state, (await accountAfterOwnProposal(account, createAccountConsensusContext(env)))!).proofBodyHash;

  // Our claim of the event waits behind the open frame.
  await propose(net, hub, user, [canonicalAccountJClaimTx({ type: 'j_event_claim', data: {
    jHeight: 10, jBlockHash: `0x${'10'.repeat(32)}`, events: [settled],
  } })], START + 2);
  expect(accountOf(hub, user).mempool.map(tx => tx.type)).toEqual(['j_event_claim']);
  expect(accountOf(hub, user).pendingAccountInput!.proposal.disputeHanko).toEqual(signed);
  expect(await rebuiltHash()).toBe(signed.proofBodyHash);

  // Even finality itself, which no Account can commit beside an open frame, moves no field of the body.
  const finalized = storedAccount(hub, user);
  applyFinalizedAccountJEvents(finalized, user.id, [settled], `0x${'d1'.repeat(20)}`);
  expect([...finalized.state.deltas.keys()]).toEqual([1]);
  expect(finalized.state.deltas.get(1)!.collateral).toBe(tokenId === 1 ? collateral : 40_000n);
  expect(await rebuiltHash(finalized)).toBe(signed.proofBodyHash);
});

// So the replay of our proposal starts from the state that we signed it on: a claim of the peer waits for our frame, or
// its frame wins and ours goes back to the queue. Neither finalizes a chain event beside a frame that is still open.
test.each([true, false])('no chain nonce is finalized beside our open proposal (user is LEFT: %p)', async userIsLeft => {
  const net = await openNet(userIsLeft);
  const { env, hub, user } = net;
  const { leftEntity, rightEntity } = accountOf(hub, user).state;
  const claim = canonicalAccountJClaimTx({ type: 'j_event_claim', data: {
    jHeight: 10, jBlockHash: `0x${'10'.repeat(32)}`, events: [{ type: 'AccountSettled', data: {
      leftEntity, rightEntity, tokenId: 1, leftReserve: '0', rightReserve: '0', collateral: '30000', ondelta: '20000', nonce: 1,
    } }],
  } });
  await pay(net, hub, user, 5n, START + 1);
  await propose(net, hub, user, [claim], START + 2);
  await deliver(net, await propose(net, user, hub, [claim], START + 2), START + 3);
  const account = storedAccount(hub, user);
  const signed = account.pendingAccountInput!.proposal.disputeHanko!;
  expect(account.state.jNonce).toBe(0);
  expect(account.pendingFrame!.accountTxs.some(tx => tx.type === 'j_event_claim')).toBe(userIsLeft);
  const rebuilt = (await accountAfterOwnProposal(account, createAccountConsensusContext(env)))!;
  expect(buildAccountProofBodyFromJurisdictions(env.state, rebuilt).proofBodyHash).toBe(signed.proofBodyHash);
});
