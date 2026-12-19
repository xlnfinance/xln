import { expect, test } from 'bun:test';
import { concat, keccak256, zeroPadValue, ZeroHash } from 'ethers';
import { deriveSignerKeySync } from '../../../account/crypto';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { resolveFinalizedPullFillRatio } from '../../../account/pull-registry-settlement';
import { generateLazyEntityId } from '../../../entity/factory';
import { handleDisputeFinalize, handlePrepareDispute } from '../../../entity/tx/handlers/dispute';
import { buildCrossJurisdictionPullBinding, buildPreparedCrossJurisdictionRoute } from '../../../extensions/cross-j';
import { prepareSignedBatch } from '../../../hanko/batch';
import { signEntityHashes } from '../../../hanko/signing';
import { createJAdapter, type JAdapter } from '../../../jurisdiction/adapter';
import { rawEventToJEvents } from '../../../jurisdiction/adapter/events/j-event-payloads';
import { createEmptyBatch, type JBatch } from '../../../jurisdiction/machine/batch';
import { decodeInt512 } from '../../../protocol/crypto/abi-money';
import { deriveDisputeTokenFinalization } from '../../../protocol/dispute/finalization';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../runtime';
import { getStaticSwapTokenDimensions } from '../../../swapbook/types';
import * as fixtures from '../../helpers/cross-j';
import { applyJEventRange } from '../../helpers/j-history';

const amount = 1_000_000n;
const startTime = 100;
const proofNonce = 1;
const seed = 'browservm-cross-j-source-refund';

function fixture(adapter: JAdapter) {
  const env = createEmptyEnv(seed);
  env.quietRuntimeLogs = true;
  const parties = ['first', 'second']
    .map(slot => {
      const signer = fixtures.registerTestSigner(env, seed, slot);
      return { signer, id: generateLazyEntityId([signer], 1n), key: deriveSignerKeySync(seed, slot) };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const user = parties[0]!,
    hub = parties[1]!;
  const source = {
    ...fixtures.makeJurisdiction('Source', 31337, '11', '12'),
    depositoryAddress: adapter.addresses.depository,
    entityProviderAddress: adapter.addresses.entityProvider,
  };
  const target = fixtures.makeJurisdiction('Target', 31338, '21', '22');
  fixtures.installJurisdictions(env, source, target);
  env.state.jReplicas.get(source.name)!.contracts!.deltaTransformer = adapter.addresses.deltaTransformer;
  const state = fixtures.makeState(user.id, user.signer, source, hub.id);
  env.state.timestamp = state.timestamp = startTime * 1000;
  fixtures.addReplica(env, state, user.signer);
  const peer = fixtures.makeState(hub.id, hub.signer, source, user.id);
  peer.profile.isHub = true;
  fixtures.addReplica(env, peer, hub.signer);
  return { adapter, env, source, target, state, user, hub, vm: adapter.getBrowserVM()! };
}
type Fixture = ReturnType<typeof fixture>;

function prepareRoute({ source, target, state, user, hub }: Fixture, deadline: number) {
  const targetHub = fixtures.entity('53'),
    targetUser = fixtures.entity('54');
  const clock = state.accounts.get(hub.id)!.state.disputeConfig;
  return buildPreparedCrossJurisdictionRoute(
    {
      orderId: 'source-user-mirror',
      makerEntityId: user.id,
      hubEntityId: hub.id,
      bookOwnerEntityId: hub.id,
      bookHubSignerId: hub.signer,
      sourceSignerId: user.signer,
      sourceHubSignerId: hub.signer,
      targetSignerId: fixtures.addr('54'),
      targetHubSignerId: fixtures.addr('53'),
      sourceDisputeConfig: clock,
      targetDisputeConfig: clock,
      source: {
        jurisdiction: fixtures.jref(source),
        entityId: user.id,
        counterpartyEntityId: hub.id,
        tokenId: 1,
        amount,
      },
      target: {
        jurisdiction: fixtures.jref(target),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 1,
        amount,
      },
      status: 'resting',
      createdAt: 1_000,
      updatedAt: 1_000,
      expiresAt: deadline * 1000,
    },
    { runtimeSeed: seed, now: 1_000 },
  );
}

async function installMirror(context: Fixture, deadline: number) {
  const { state, user, hub, env, vm } = context;
  const route = prepareRoute(context, deadline);
  const pull = route.sourcePull!;
  const account = fixtures.getTestAccountForWrite(state, hub.id);
  const collateral = await vm.getCollateral(user.id, hub.id, 1);
  expect(collateral).toEqual({ collateral: amount, ondelta: amount });
  expect(account.state.leftEntity).toBe(user.id);
  expect(pull.signedAmount).toBe(-amount);
  fixtures.putTestAccountDelta(account, { ...account.state.deltas.get(1)!, ...collateral, leftHold: amount });
  fixtures.putTestAccountPull(account, pull.pullId, {
    ...pull,
    amount: pull.signedAmount,
    claimedRatio: 0,
    claimedAmount: 0n,
    crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
    createdHeight: 1,
    createdTimestamp: 1_000,
  });
  fixtures.putTestAccountSwapOffer(account, {
    offerId: route.orderId,
    ...getStaticSwapTokenDimensions(1, 1),
    makerIsLeft: true,
    giveTokenId: 1,
    giveAmount: amount,
    wantTokenId: 1,
    wantAmount: amount,
    quantizedGive: amount,
    quantizedWant: amount,
    maxFee: 0n,
    minNetReceive: amount,
    priceTicks: 1_000n,
    timeInForce: 0,
    createdHeight: 1,
    crossJurisdiction: route,
  });
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account);
  const digest = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, proofNonce, true);
  account.counterpartyDisputeHash = digest;
  account.counterpartyDisputeProofHanko = (await signEntityHashes(env, hub.id, hub.signer, [digest]))[0]!;
  account.counterpartyDisputeProofBodyHash = proofBodyHash;
  account.counterpartyDisputeProofProposerIsLeft = true;
  account.counterpartyDisputeProofNonce = proofNonce;
  return { route, proofBodyHash, collateral };
}

function signBatch({ adapter, user }: Fixture, batch: JBatch, nonce: bigint) {
  return prepareSignedBatch(batch, user.id, user.key, 31337n, adapter.addresses.depository, nonce);
}

function submit({ adapter, vm }: Fixture, signed: ReturnType<typeof signBatch>, second: number) {
  vm.setBlockTimestamp(second * 1000);
  return adapter.processBatch(signed.encodedBatch, signed.hankoData, signed.nextNonce);
}

async function deposit(context: Fixture) {
  const { adapter, user, hub } = context;
  const token = (await adapter.getTokenRegistry()).find(row => row.symbol === 'USDC')!;
  expect([token.tokenId, token.decimals]).toEqual([1, 6]);
  await adapter.fundSignerWallet!(user.signer, amount, token.symbol);
  const balance = (owner: string) => adapter.getErc20Balance(token.address, owner);
  expect(await balance(user.signer)).toBe(amount);
  const custody = await balance(adapter.addresses.depository);
  await adapter.approveErc20(user.key, token.address, adapter.addresses.depository, amount);
  await adapter.externalTokenToReserve(user.key, user.id, token.address, amount, { internalTokenId: token.tokenId });
  expect(await balance(user.signer)).toBe(0n);
  expect(await balance(adapter.addresses.depository)).toBe(custody + amount);
  expect(await adapter.getReserves(user.id, 1)).toBe(amount);
  const funding = createEmptyBatch();
  funding.reserveToCollateral.push({ tokenId: 1, receivingEntity: user.id, pairs: [{ entity: hub.id, amount }] });
  await submit(context, signBatch(context, funding, 1n), 1);
  expect(await adapter.getReserves(user.id, 1)).toBe(0n);
  return { balance, custody };
}

async function startDispute(context: Fixture, deadline: number) {
  const { state, user, hub, env, source } = context;
  const { route, proofBodyHash, collateral } = await installMirror(context, deadline);
  // Only the Hub owns a book row. Waiting for removal of a mirror would strand the user.
  const data = { counterpartyEntityId: hub.id, crossJurisdictionRouteId: route.orderId };
  const prepared = await handlePrepareDispute(state, { type: 'prepareDispute', data }, env);
  expect(prepared.outputs.flatMap(out => out.entityTxs?.map(tx => tx.type))).toEqual(['j_broadcast']);
  const frozen = prepared.newState.accounts.get(hub.id)!;
  expect(frozen.status).toBe('disputed');
  expect(frozen.disputePrepare).toBeUndefined();
  expect(frozen.state.swapOffers.has(route.orderId)).toBe(true);
  expect(frozen.state.pulls!.size).toBe(1);
  const batch = prepared.newState.jBatchState!.batch;
  expect(batch.disputeStarts).toHaveLength(1);
  const start = batch.disputeStarts[0]!;
  expect(start.proofbodyHash).toBe(proofBodyHash);
  expect(start.initialProofbody.transformers).toHaveLength(1);
  expect(batch.hashLadderRegistrations).toHaveLength(0);
  const receipt = await submit(context, signBatch(context, batch, 2n), startTime);
  const raw = receipt.events.find(entry => entry.name === 'DisputeStarted')!;
  const event = rawEventToJEvents(raw, user.id)[0]!;
  const result = await applyJEventRange(
    prepared.newState,
    {
      from: user.signer,
      jurisdictionRef: source.name,
      event,
      observedAt: raw.blockNumber,
      blockNumber: raw.blockNumber,
      blockHash: raw.blockHash,
      transactionHash: raw.transactionHash,
    },
    env,
  );
  await checkStarted(context, result.newState, start.initialProofbody, route.sourcePull!, collateral);
  return result.newState;
}

async function checkStarted(
  { adapter, user, hub }: Fixture,
  state: Fixture['state'],
  proofbody: JBatch['disputeStarts'][number]['initialProofbody'],
  pull: NonNullable<ReturnType<typeof prepareRoute>['sourcePull']>,
  collateral: { collateral: bigint; ondelta: bigint },
) {
  const account = state.accounts.get(hub.id)!;
  expect(account.activeDispute?.observedOnChain).toBe(true);
  expect(account.activeDispute?.startedByLeft).toBe(true);
  expect(account.activeDispute?.disputeTimeout).toBe(startTime + 20);
  const live = await adapter.getAccountInfo(user.id, hub.id);
  expect(live.nonce).toBe(BigInt(proofNonce));
  expect(live.disputeTimeout).toBe(BigInt(startTime + 20));
  const hash = keccak256(concat([pull.fullHash, pull.partialRoot]));
  expect([...(await adapter.depository.getHashLadderReveal(hub.id, user.id, hash, false))]).toEqual([0n, 0n]);
  expect(
    resolveFinalizedPullFillRatio({
      account,
      proofbody,
      expectedPull: pull,
      targetRole: false,
      canonicalDeltaTransformerAddress: adapter.addresses.deltaTransformer,
    }),
  ).toBe(0);
  const prediction = deriveDisputeTokenFinalization({
    ...collateral,
    tokenId: 1,
    leftReserve: 0n,
    rightReserve: 0n,
    offdelta: decodeInt512(proofbody.offdeltas[0]!),
  });
  expect(prediction.after.reserves).toEqual({ left: amount, right: 0n });
  expect(prediction.conservation.conserved).toBe(true);
}

async function finalize(context: Fixture, state: Fixture['state'], boundary: number) {
  const { env, user, hub, adapter, vm } = context;
  const tx = { type: 'disputeFinalize' as const, data: { counterpartyEntityId: hub.id } };
  state.timestamp = boundary * 1000;
  const early = await handleDisputeFinalize(state, tx, env);
  expect(early.newState.jBatchState!.batch.disputeFinalizations).toHaveLength(0);
  early.newState.timestamp += 1000;
  const ready = await handleDisputeFinalize(early.newState, tx, env);
  const batch = ready.newState.jBatchState!.batch;
  expect(batch.disputeFinalizations).toHaveLength(1);
  expect(batch.disputeFinalizations[0]!.submitNotBeforeTimestamp).toBe(boundary + 1);
  const signed = signBatch(context, batch, 3n);
  // Same exact signed bytes at the last forbidden and first admissible second.
  await expect(submit(context, signed, boundary)).rejects.toThrow('Batch processing failed: revert');
  expect(await adapter.getEntityNonce(user.id)).toBe(3n);
  expect(await adapter.getCollateral(user.id, hub.id, 1)).toBe(amount);
  expect(await adapter.getReserves(user.id, 1)).toBe(0n);
  const receipt = await submit(context, signed, boundary + 1);
  expect(receipt.events.filter(entry => entry.name === 'DisputeFinalized')).toHaveLength(1);
  expect(await adapter.getAccountInfo(user.id, hub.id)).toMatchObject({
    nonce: 2n,
    disputeHash: ZeroHash,
    disputeTimeout: 0n,
  });
  expect(await vm.getCollateral(user.id, hub.id, 1)).toEqual({ collateral: 0n, ondelta: 0n });
  expect(await adapter.getReserves(user.id, 1)).toBe(amount);
  expect(await adapter.getReserves(hub.id, 1)).toBe(0n);
  for (const id of [user.id, hub.id]) expect(await adapter.getDebts!(id, 1)).toEqual([]);
}

test.each([90, 130])('source user mirror refunds zero fill after both clocks (D=%i, T=120)', async deadline => {
  const adapter = await createJAdapter({ mode: 'browservm', chainId: 31337 });
  try {
    await adapter.deployStack();
    const context = fixture(adapter);
    const { user, hub } = context;
    const { balance, custody } = await deposit(context);
    const state = await startDispute(context, deadline);
    const boundary = Math.max(deadline, startTime + 20);
    await finalize(context, state, boundary);
    expect(await balance(user.signer)).toBe(0n);
    const refund = createEmptyBatch();
    refund.reserveToExternalToken.push({ tokenId: 1, receivingEntity: zeroPadValue(user.signer, 32), amount });
    await submit(context, signBatch(context, refund, 4n), boundary + 2);
    expect(await adapter.getEntityNonce(user.id)).toBe(5n);
    expect(await adapter.getReserves(user.id, 1)).toBe(0n);
    expect(await balance(user.signer)).toBe(amount);
    expect(await balance(hub.signer)).toBe(0n);
    expect(await balance(adapter.addresses.depository)).toBe(custody);
  } finally {
    await adapter.close();
  }
});
