/**
 * Live registration scenario, part 3: value leaves in tokens listed after boot.
 *
 * A user withdraws to an ERC-20 wallet, a 2-of-3 company registered on the
 * running system receives a new token and withdraws it under its board
 * threshold, and a user closes an Account by dispute. Every balance is exact.
 */

import { ethers } from 'ethers';

import type { ConsensusConfig } from '../../entity/types';
import { encodeBoard, generateNumberedEntityId } from '../../entity/factory';
import { resolveScenarioBoardSigner, type RegisteredEntity } from '../harness/boot';
import {
  advanceScenarioPastDisputeTimeout,
  assert,
  commitRuntimeInput,
  converge,
  convergeWithOffline,
  findReplica,
  getProcess,
  pinScenarioJurisdictionUnix,
  processJEvents,
  syncChain,
} from '../harness/helpers';
import { executeCollectiveWithVotes, importBoardReplicas, requireReplica } from '../consensus/multi-sig';
import {
  erc20,
  fundGas,
  signerWallet,
  submit,
  units,
  type LiveRegistrationContext,
  type LiveToken,
} from './live-registration-setup';

const COMPANY_SIGNERS = ['5', '6', '7'];
const COMPANY_THRESHOLD = 2n;
const DISPUTE_START_UNIX = 4_102_500_000;
const NO_OFFLINE_SIGNERS = new Set<string>();
/** Three signers attest the funding J block while they vote; each vote needs more rounds than a quiet board. */
const COMPANY_CONVERGENCE_CYCLES = 160;

const asExternalDestination = (address: string): string => ethers.zeroPadValue(address, 32);

/** Reserve -> the entity signer's own ERC-20 wallet, in the token's own decimals. */
export const withdrawToWallet = async (
  ctx: LiveRegistrationContext,
  entity: RegisteredEntity,
  token: LiveToken,
  amount: bigint,
): Promise<void> => {
  const wallet = signerWallet(ctx, entity.signer);
  const contract = erc20(token.address, ctx.jadapter.provider);
  const walletBefore = await contract.balanceOf(wallet.address);
  const reserveBefore = await ctx.jadapter.getReserves(entity.id, token.tokenId);
  await submit(ctx, entity, [
    { type: 'r2e', data: { receivingEntity: asExternalDestination(wallet.address), tokenId: token.tokenId, amount } },
    { type: 'j_broadcast', data: {} },
  ]);
  await syncChain(ctx.env, 6);
  assert((await contract.balanceOf(wallet.address)) === walletBefore + amount, `${entity.name} wallet received ${amount} ${token.symbol}`);
  assert(
    (await ctx.jadapter.getReserves(entity.id, token.tokenId)) === reserveBefore - amount,
    `${entity.name} on-chain reserve debited ${amount} ${token.symbol}`,
  );
  assert(
    (findReplica(ctx.env, entity.id)[1].state.reserves.get(token.tokenId) ?? 0n) === reserveBefore - amount,
    `${entity.name} runtime reserve debited ${amount} ${token.symbol}`,
  );
  ctx.supply.set(token.tokenId, (ctx.supply.get(token.tokenId) ?? 0n) - amount);
};

/**
 * A stranger registers a 2-of-3 company on the running system. The hub pays it
 * in the 8-decimal token; two of its three signers then withdraw part of it.
 */
export const registerCompanyAndWithdraw = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { env, jadapter } = ctx;
  const { t8 } = ctx.tokens;
  const validators = COMPANY_SIGNERS.map(alias => resolveScenarioBoardSigner(env, alias));
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: COMPANY_THRESHOLD,
    validators,
    shares: Object.fromEntries(validators.map(validator => [validator, 1n])),
    jurisdiction: ctx.jurisdiction,
  };
  const registry = jadapter.entityRegistry.connect(ctx.stranger);
  const companyId = generateNumberedEntityId(Number(await registry.nextNumber())).toLowerCase();
  const receipt = await (await registry.registerNumberedEntity(encodeBoard(config, env))).wait();
  assert(receipt?.status === 1, 'stranger registered a 2-of-3 company on the running system');
  for (const validator of validators) await fundGas(jadapter, validator);
  // A numbered Entity is imported only after the watcher observed its board on the chain.
  await syncChain(env, 3);
  await commitRuntimeInput(env, { runtimeTxs: importBoardReplicas(env, companyId, 'Company', config, 100), entityInputs: [] });
  await processJEvents(env);
  await convergeWithOffline(env, NO_OFFLINE_SIGNERS, 40, 'company-import');

  const received = units(t8, 25n, 1n);
  const withdrawn = units(t8, 10n, 50_000_000n);
  const companyReserve = (): bigint[] =>
    validators.map(validator => requireReplica(env, companyId, validator).state.reserves.get(t8.tokenId) ?? 0n);
  await submit(ctx, ctx.hub, [
    { type: 'r2r', data: { toEntityId: companyId, tokenId: t8.tokenId, amount: received } },
    { type: 'j_broadcast', data: {} },
  ]);
  await syncChain(env, 8);
  await convergeWithOffline(env, NO_OFFLINE_SIGNERS, 40, 'company-funded');
  assert((await jadapter.getReserves(companyId, t8.tokenId)) === received, `company on-chain reserve is ${received} ${t8.symbol}`);
  assert(companyReserve().every(reserve => reserve === received), `all three company signers see ${received} ${t8.symbol}`);

  const destination = ctx.stranger.address;
  const contract = erc20(t8.address, jadapter.provider);
  const destinationBefore = await contract.balanceOf(destination);
  await executeCollectiveWithVotes(env, {
    entityId: companyId,
    validators,
    proposer: validators[0]!,
    voters: [validators[1]!],
    txs: [
      { type: 'r2e', data: { receivingEntity: asExternalDestination(destination), tokenId: t8.tokenId, amount: withdrawn } },
      { type: 'j_broadcast', data: {} },
    ],
    offlineSigners: NO_OFFLINE_SIGNERS,
    convergenceCycles: COMPANY_CONVERGENCE_CYCLES,
    assertBeforeQuorum: () =>
      assert(companyReserve().every(reserve => reserve === received), 'one signer of three moves nothing'),
  });
  await syncChain(env, 8);
  await convergeWithOffline(env, NO_OFFLINE_SIGNERS, 40, 'company-withdrawn');
  assert(
    (await contract.balanceOf(destination)) === destinationBefore + withdrawn,
    `2-of-3 company withdrew exactly ${withdrawn} ${t8.symbol} to an ERC-20 wallet`,
  );
  assert(
    (await jadapter.getReserves(companyId, t8.tokenId)) === received - withdrawn,
    `company on-chain reserve is ${received - withdrawn} ${t8.symbol}`,
  );
  assert(companyReserve().every(reserve => reserve === received - withdrawn), 'all three company signers agree on the reserve');
  ctx.supply.set(t8.tokenId, (ctx.supply.get(t8.tokenId) ?? 0n) - withdrawn);
};

/**
 * Bob closes his Account with the hub by dispute. The Depository applies the last
 * co-signed state: each side's reserve grows by exactly its share of each token.
 */
export const disputeAndFinalize = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { env, jadapter, hub, bob } = ctx;
  const { t18, t6 } = ctx.tokens;
  const process = await getProcess();
  const account = () => findReplica(env, bob.id)[1].state.accounts.get(hub.id);
  // Hub put up 500 of the 6-decimal token and owes Bob the routed payment plus the swap proceeds.
  // Bob put up 100.000000000000000001 of the 18-decimal token and sold 10 of it.
  const bobShare = new Map([[t6, units(t6, 120n, 1n)], [t18, units(t18, 90n, 1n)]]);
  const hubShare = new Map([[t6, units(t6, 380n) - 1n], [t18, units(t18, 10n)]]);
  const reserves = async (entityId: string) =>
    new Map(await Promise.all([t6, t18].map(async token => [token, await jadapter.getReserves(entityId, token.tokenId)] as const)));
  const bobBefore = await reserves(bob.id);
  const hubBefore = await reserves(hub.id);

  await submit(ctx, bob, [{ type: 'prepareDispute', data: { counterpartyEntityId: hub.id, description: 'live-registration exit' } }]);
  assert(account()?.status === 'disputed', 'Bob froze the Account');
  await pinScenarioJurisdictionUnix(env, jadapter, DISPUTE_START_UNIX);
  await submit(ctx, bob, [{ type: 'j_broadcast', data: {} }]);
  await syncChain(env, 5);
  await processJEvents(env);
  await converge(env, 12);
  const timeout = Number(account()?.activeDispute?.disputeTimeout ?? 0);
  assert(timeout > 0, 'dispute started on the chain with a deadline');
  for (const token of [t6, t18]) {
    assert((await jadapter.getReserves(bob.id, token.tokenId)) === bobBefore.get(token), `dispute start moved no ${token.symbol}`);
  }

  await advanceScenarioPastDisputeTimeout(env, jadapter, timeout);
  for (let tick = 0; tick < 40 && account()?.activeDispute; tick += 1) {
    env.state.timestamp += 1000;
    await process(env);
    await syncChain(env, 3);
    await processJEvents(env);
    await converge(env, 6);
  }
  assert(!account()?.activeDispute && account()?.status === 'disputed', 'dispute finalized and the Account stays closed');
  for (const token of [t6, t18]) {
    assert(
      (await jadapter.getReserves(bob.id, token.tokenId)) === bobBefore.get(token)! + bobShare.get(token)!,
      `Bob reserve grew by exactly ${bobShare.get(token)} ${token.symbol}`,
    );
    assert(
      (await jadapter.getReserves(hub.id, token.tokenId)) === hubBefore.get(token)! + hubShare.get(token)!,
      `Hub reserve grew by exactly ${hubShare.get(token)} ${token.symbol}`,
    );
    assert(
      (await jadapter.getCollateral(bob.id, hub.id, token.tokenId)) === 0n,
      `no ${token.symbol} collateral is left in the closed Account`,
    );
  }
};
