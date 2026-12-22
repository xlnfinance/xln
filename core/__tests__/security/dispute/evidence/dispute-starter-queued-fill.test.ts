import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';
import { registerSignerKey } from '../../../../account/crypto';
import { proposeAccountFrame } from '../../../../account/consensus';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import { canonicalAccountJClaimTx } from '../../../../account/j-claims/pending';
import { openAccountProposal } from '../../../../account/consensus/dispute/policy';
import { createDefaultDelta } from '../../../../account/state/delta';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { ACCOUNT_WORK_PENDING, classifyAccountWork } from '../../../../entity/account/account-work-flags';
import { accountAfterOwnProposal } from '../../../../entity/dispute-secret-arguments';
import { generateLazyEntityId } from '../../../../entity/factory';
import { readEntityFrameEventMessages } from '../../../../entity/frame-events';
import { initCrontab } from '../../../../entity/scheduler';
import { handlePrepareDispute } from '../../../../entity/tx/handlers/dispute';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../../hanko/batch';
import { signEntityHashes } from '../../../../hanko/signing';
import { createJAdapter } from '../../../../jurisdiction/adapter';
import { createEmptyBatch } from '../../../../jurisdiction/machine/batch';
import { counterProofCommitment } from '../../../../protocol/dispute/dispute-hash';
import { createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { decodeValidatedBuffer, encodeBuffer } from '../../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../../node/storage/schema/authoritative-schema';
import { createEmptyEnv } from '../../../../runtime';
import type { AccountTx } from '../../../../types/account';
import { addReplica, installJurisdictions, makeJurisdiction, makeState, openWritableEntityAccounts } from '../../../helpers/cross-j';
import { swapResolveTx } from '../../../helpers/consensus/swap-resolve';

// The hub fills Bob's order while its own frame N+1 waits for Bob's ACK, then Bob goes
// silent and the hub starts a dispute on N (proof 7). Bob may answer with 7 and the start arguments,
// or with a newer proof that the hub signed itself: 8 is N+1, 9 is a refusal that signs N again.
// The fill must survive every answer, and it must count once.
type Fill = 'behind the frame' | 'behind a one-sided J claim' | 'inside the frame' | 'during preparation' | 'one of two equal orders';
test.each<[number, Fill]>([
  [7, 'behind the frame'], [8, 'behind the frame'], [9, 'behind the frame'],
  [7, 'behind a one-sided J claim'], [8, 'behind a one-sided J claim'],
  [7, 'inside the frame'], [8, 'inside the frame'],
  [7, 'during preparation'], [8, 'during preparation'],
  [7, 'one of two equal orders'], [8, 'one of two equal orders'],
])('the peer answers with proof %i and keeps a fill %s', async (answer, fill) => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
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
    const offerIds = fill === 'one of two equal orders' ? ['another', 'order'] : ['order'];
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
    account.proofHeader.nextProofNonce = 8;
    const resolve = swapResolveTx({ offerId: 'order', giveTokenId: 1, wantTokenId: 2, giveAmount: 50n }, { giveAmount: 50n, wantAmount: 60n });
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
    expect(sent.proofNonce).toBe(8);
    const signedNext = buildAccountProofBodyFromJurisdictions(env.state, (await accountAfterOwnProposal(account, createAccountConsensusContext(env)))!);
    expect(signedNext.proofBodyHash).toBe(sent.proofBodyHash);
    const waits = fill === 'during preparation';
    if (!waits && fill !== 'inside the frame') account.mempool.push(resolve);
    const refusalHash = createDisputeProofHashWithNonce(account.state, signedN.proofBodyHash, domain, 9, true);
    if (answer === 9) {
      account.currentDisputeProofNonce = 9;
      account.currentDisputeProofProposerIsLeft = true;
      account.currentDisputeProofBodyHash = signedN.proofBodyHash;
      account.currentDisputeHash = refusalHash;
    }

    const prepare = { type: 'prepareDispute' as const, data: { counterpartyEntityId: bob.id, minCooldownMs: waits ? 1_000 : 0 } };
    let prepared = await handlePrepareDispute(state, prepare, env);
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
      prepared = await handlePrepareDispute(prepared.newState, prepare, env);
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

    // The strongest answer the contract allows Bob: he cannot choose the starter's arguments.
    const next = answer === 8;
    const newer = answer > 7;
    const answered = createDisputeProofHashWithNonce(account.state,
      next ? sent.proofBodyHash : signedN.proofBodyHash, domain, answer, newer);
    expect(answered).toBe(next ? sent.hash : newer ? refusalHash : hashN);
    const covered = start.starterCounterProofCommitment ===
      counterProofCommitment(answer, newer, next ? sent.proofBodyHash : signedN.proofBodyHash);
    // Nothing is left to argue for the frame that already holds the fill.
    expect(covered).toBe(newer && fill !== 'inside the frame');
    const exit = createEmptyBatch();
    exit.disputeFinalizations.push({
      counterentity: hub.id, initialNonce: 7, finalNonce: answer, proposerIsLeft: newer,
      initialProofbodyHash: start.proofbodyHash,
      finalProofbody: next ? signedNext.proofBodyStruct : start.initialProofbody,
      starterArguments: !newer ? start.starterInitialArguments : covered ? start.starterCounterArguments : '0x',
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

// `commitment(8, true, [0x5a; 32])` in rscore/crates/entity-kernel/src/local_financial/dispute/tests.rs.
test('names the newer proof with the bytes that the court and Rust use', () => {
  expect(counterProofCommitment(8, true, `0x${'5a'.repeat(32)}`))
    .toBe('0x195bf090dfde5fc204584c1e7aa364c2df8a6c300fa58913ae4b8a3e7bca1cfd');
});
