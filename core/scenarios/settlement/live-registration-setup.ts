/**
 * Live registration scenario, part 1: the stand and everything registered on it after boot.
 *
 * The stack starts as a production deploy leaves it: exactly one listed token, the
 * canonical stablecoin at id 1 with 6 decimals, listed through the Foundation lane.
 * A hub, two users and three plain ERC-20s deployed by a stranger are then registered
 * on the running system; the Foundation lists the tokens, the stranger cannot.
 *
 * The tokens are listed in the order 18, 6, 8 decimals on purpose. They take ids 2, 3
 * and 4, which the built-in development catalog uses for WETH (18 decimals), USDT
 * (6 decimals) and TRX. Ids 2 and 3 therefore match that table in both id and
 * decimals, and the token at id 2 also calls itself WETH: only a reference row
 * that pins the contract address tells these tokens from the catalog assets.
 */

import { ethers } from 'ethers';

import {
  ERC20Mock__factory,
  FeeOnTransferERC20__factory,
} from '../../../jurisdictions/typechain-types/index.ts';
import type { RuntimeReplica } from '../../runtime/types';
import type { JAdapter, JTokenInfo } from '../../jurisdiction/adapter/types';
import type { JurisdictionConfig } from '../../entity/types';
import type { EntityTx } from '../../types/entity-tx';
import { resolveJAdapterPrivateKey } from '../../jurisdiction/adapter';
import { foundationRegisterExternalToken } from '../../jurisdiction/adapter/operations/foundation-token-listing';
import { buildSingleSignerHanko } from '../../hanko/batch';
import { getSignerPrivateKey } from '../../account/crypto';
import {
  bindScenarioJReplica,
  createJReplica,
  createJurisdictionConfig,
  ensureJAdapter,
  getJAdapterMode,
  registerEntities,
  resolveScenarioJurisdictionAddress,
  type RegisteredEntity,
} from '../harness/boot';
import {
  assert,
  findReplica,
  getProcess,
  syncChain,
} from '../harness/helpers';
import { assertOnchainDepositoryParity, checkFullFinancialConservation } from '../harness/solvency-check';

export const NAME = 'live-registration';
export const JURISDICTION = 'Live Registration';
const FOUNDATION_ENTITY_ID = ethers.zeroPadValue(ethers.toBeHex(1), 32);
/** Production stack manifests pin exactly this genesis token (stack-manager/validation.ts). */
const GENESIS_STABLECOIN = { symbol: 'USDT', name: 'Tether USD', decimals: 6, tokenId: 1 } as const;
const SIGNER_GAS_WEI = ethers.parseEther('1');

export type LiveToken = Readonly<{ tokenId: number; address: string; symbol: string; decimals: number }>;
type TokenSpec = Readonly<{ symbol: string; name: string; decimals: number }>;

const NEW_TOKENS = [
  // The counterexample for the USD anchor: a stranger's contract that calls itself
  // WETH, has WETH's 18 decimals and lands on id 2, the catalog slot of WETH.
  { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
  { symbol: 'LRA', name: 'Live Registered A', decimals: 6 },
  { symbol: 'LRB', name: 'Live Registered B', decimals: 8 },
] as const satisfies readonly TokenSpec[];

export type LiveRegistrationContext = {
  env: RuntimeReplica;
  jadapter: JAdapter;
  jurisdiction: JurisdictionConfig;
  foundationKey: string;
  stranger: ethers.Wallet;
  hub: RegisteredEntity;
  alice: RegisteredEntity;
  bob: RegisteredEntity;
  /** Named by decimals: t18 = id 2, t6 = id 3, t8 = id 4. */
  tokens: { t18: LiveToken; t6: LiveToken; t8: LiveToken };
  /** Expected reserves + collateral per token id, updated by every step that moves value across the chain edge. */
  supply: Map<number, bigint>;
};

/** Whole units of a token in its own on-chain decimals. */
export const units = (token: Pick<LiveToken, 'decimals'>, whole: bigint, fraction = 0n): bigint =>
  whole * 10n ** BigInt(token.decimals) + fraction;

export const erc20 = (address: string, runner: ethers.ContractRunner) => ERC20Mock__factory.connect(address, runner);

export const signerWallet = (ctx: Pick<LiveRegistrationContext, 'env' | 'jadapter'>, signer: string): ethers.Wallet =>
  new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(ctx.env, signer)), ctx.jadapter.provider);

export const submit = async (
  ctx: Pick<LiveRegistrationContext, 'env'>,
  entity: RegisteredEntity,
  entityTxs: EntityTx[],
): Promise<void> => {
  const process = await getProcess();
  await process(ctx.env, [{ entityId: entity.id, signerId: entity.signer, entityTxs }]);
};

export const committedRegistry = (env: RuntimeReplica): readonly JTokenInfo[] => {
  const registry = env.state.jReplicas.get(JURISDICTION)?.tokenRegistry;
  if (!registry) throw new Error('LIVE_REGISTRATION_COMMITTED_REGISTRY_MISSING');
  return registry;
};

/** The call must revert with exactly this Solidity custom error; any other failure is not the rule under test. */
const expectRevert = async (label: string, customError: string, attempt: () => Promise<unknown>): Promise<void> => {
  const selector = ethers.id(customError).slice(0, 10);
  let data: unknown;
  try {
    await attempt();
  } catch (error) {
    data = (error as { data?: unknown }).data;
  }
  assert(data === selector, `${label} reverts with ${customError}`);
};

/** Deploy the stack with no development tokens, then list the one production genesis token. */
const bootProductionGenesis = async (
  env: RuntimeReplica,
): Promise<Pick<LiveRegistrationContext, 'jadapter' | 'jurisdiction' | 'foundationKey'>> => {
  const mode = getJAdapterMode();
  if (mode === 'browservm') throw new Error('LIVE_REGISTRATION_RPC_REQUIRED');
  const jadapter = await ensureJAdapter(env, mode, { deployStack: true, devGenesisTokens: 'none' });
  assert((await jadapter.getTokenRegistry()).length === 0, 'stack deploys with no listed token');
  // The deployer is the genesis 1-of-1 Foundation board (rpc-contract-stack.ts deployEntityRegistry).
  const foundationKey = resolveJAdapterPrivateKey({ mode, chainId: jadapter.chainId });
  if (!foundationKey) throw new Error('LIVE_REGISTRATION_FOUNDATION_KEY_MISSING');
  const stablecoin = await new ERC20Mock__factory(jadapter.signer).deploy(
    GENESIS_STABLECOIN.name,
    GENESIS_STABLECOIN.symbol,
    GENESIS_STABLECOIN.decimals,
    1_000_000n * 10n ** BigInt(GENESIS_STABLECOIN.decimals),
  );
  await stablecoin.waitForDeployment();
  await foundationRegisterExternalToken(jadapter.entityRegistry, {
    depository: jadapter.addresses.depository,
    tokenType: 0,
    contractAddress: await stablecoin.getAddress(),
    externalTokenId: 0n,
  }, foundationKey);
  // The stack's signed configuration pins one reference asset: this contract is USDT.
  await bindScenarioJReplica(env, createJReplica(env, JURISDICTION, jadapter.addresses.depository), jadapter, [
    { asset: 'USDT', tokenId: GENESIS_STABLECOIN.tokenId, address: await stablecoin.getAddress() },
  ]);
  jadapter.startWatching(env);
  const genesis = committedRegistry(env);
  assert(
    genesis.length === 1 &&
      genesis[0]!.tokenId === GENESIS_STABLECOIN.tokenId &&
      genesis[0]!.symbol === GENESIS_STABLECOIN.symbol &&
      genesis[0]!.decimals === GENESIS_STABLECOIN.decimals,
    'committed registry at boot holds only USDT at id 1 with 6 decimals',
  );
  const jurisdiction = createJurisdictionConfig(
    JURISDICTION,
    jadapter.addresses.depository,
    jadapter.addresses.entityRegistry,
    resolveScenarioJurisdictionAddress(mode),
    Number(jadapter.chainId),
  );
  return { jadapter, jurisdiction, foundationKey };
};

export const fundGas = async (jadapter: JAdapter, address: string): Promise<void> => {
  await (await jadapter.signer.sendTransaction({ to: address, value: SIGNER_GAS_WEI })).wait();
};

/** A stranger (not the deployer, not the Foundation) deploys the three plain ERC-20s. */
const deployStrangerTokens = async (
  stranger: ethers.Wallet,
): Promise<Array<TokenSpec & { address: string }>> => {
  const deployed: Array<TokenSpec & { address: string }> = [];
  for (const spec of NEW_TOKENS) {
    const contract = await new ERC20Mock__factory(stranger).deploy(
      spec.name,
      spec.symbol,
      spec.decimals,
      1_000_000n * 10n ** BigInt(spec.decimals),
    );
    await contract.waitForDeployment();
    deployed.push({ ...spec, address: await contract.getAddress() });
  }
  return deployed;
};

/**
 * Listing authority is the Foundation board alone. The stranger tries all three
 * doors: the Depository entrypoint, the local admin lane, and the Foundation
 * lane with a Hanko signed by the stranger's own key.
 */
const assertStrangerCannotList = async (
  jadapter: JAdapter,
  stranger: ethers.Wallet,
  tokenAddress: string,
): Promise<void> => {
  const before = await jadapter.depository.getTokensLength();
  const depository = jadapter.depository.connect(stranger);
  const registry = jadapter.entityRegistry.connect(stranger);
  await expectRevert('stranger Depository.registerExternalToken', 'E2()', async () =>
    (await depository.registerExternalToken(0, tokenAddress, 0n)).wait());
  await expectRevert('stranger Depository.adminRegisterExternalToken', 'E2()', async () =>
    (await depository.adminRegisterExternalToken({
      entity: ethers.ZeroHash,
      contractAddress: tokenAddress,
      externalTokenId: 0,
      tokenType: 0,
      internalTokenId: 0,
      amount: 1n,
    })).wait());
  const actionNonce = (await registry.entityActionNonces(FOUNDATION_ENTITY_ID)) + 1n;
  const actionHash = await registry.computeFoundationActionHash(
    await registry.FOUNDATION_REGISTER_TOKEN(),
    ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint8', 'address', 'uint256'],
      [jadapter.addresses.depository, 0, tokenAddress, 0n],
    )),
    actionNonce,
  );
  const forgedHanko = buildSingleSignerHanko(FOUNDATION_ENTITY_ID, actionHash, stranger.privateKey);
  await expectRevert('stranger foundationRegisterExternalToken with its own Hanko', 'InvalidFoundationAuthorization()', async () =>
    (await registry.foundationRegisterExternalToken(
      jadapter.addresses.depository, 0, tokenAddress, 0n, forgedHanko, actionNonce,
    )).wait());
  assert((await jadapter.depository.getTokensLength()) === before, 'rejected listings leave the registry unchanged');
};

/** The Foundation lists the stranger's tokens; the watcher commits what the chain says about each. */
const listThroughFoundation = async (
  ctx: Pick<LiveRegistrationContext, 'env' | 'jadapter' | 'foundationKey'>,
  deployed: ReadonlyArray<TokenSpec & { address: string }>,
): Promise<LiveToken[]> => {
  for (const token of deployed) {
    await foundationRegisterExternalToken(ctx.jadapter.entityRegistry, {
      depository: ctx.jadapter.addresses.depository,
      tokenType: 0,
      contractAddress: token.address,
      externalTokenId: 0n,
    }, ctx.foundationKey);
  }
  await syncChain(ctx.env, 3);
  const registry = committedRegistry(ctx.env);
  return deployed.map((token, index) => {
    const entry = registry.find(candidate => candidate.address.toLowerCase() === token.address.toLowerCase());
    assert(!!entry, `${token.symbol} is in the committed registry after listing`);
    assert(entry.tokenId === GENESIS_STABLECOIN.tokenId + 1 + index, `${token.symbol} takes token id ${entry.tokenId}`);
    assert(
      entry.symbol === token.symbol && entry.decimals === token.decimals && entry.tokenType === 0,
      `${token.symbol} committed with symbol and ${token.decimals} decimals from the chain`,
    );
    return { tokenId: entry.tokenId, address: entry.address, symbol: entry.symbol, decimals: entry.decimals };
  });
};

/** Real ERC-20 deposit: approve + Depository.processBatch(externalTokenToReserve) signed by the entity. */
export const depositToReserve = async (
  ctx: LiveRegistrationContext,
  entity: RegisteredEntity,
  token: LiveToken,
  amount: bigint,
): Promise<void> => {
  const wallet = signerWallet(ctx, entity.signer);
  const contract = erc20(token.address, ctx.stranger);
  await (await contract.transfer(wallet.address, amount)).wait();
  const walletBefore = await contract.balanceOf(wallet.address);
  const depositoryBefore = await contract.balanceOf(ctx.jadapter.addresses.depository);
  const reserveBefore = await ctx.jadapter.getReserves(entity.id, token.tokenId);
  await ctx.jadapter.externalTokenToReserve(
    getSignerPrivateKey(ctx.env, entity.signer), entity.id, token.address, amount, { internalTokenId: token.tokenId },
  );
  await syncChain(ctx.env, 3);
  assert((await contract.balanceOf(wallet.address)) === walletBefore - amount, `${entity.name} wallet debited ${amount} ${token.symbol}`);
  assert(
    (await contract.balanceOf(ctx.jadapter.addresses.depository)) === depositoryBefore + amount,
    `Depository holds ${amount} more ${token.symbol}`,
  );
  assert(
    (await ctx.jadapter.getReserves(entity.id, token.tokenId)) === reserveBefore + amount,
    `${entity.name} on-chain reserve credited ${amount} ${token.symbol}`,
  );
  assert(
    (findReplica(ctx.env, entity.id)[1].state.reserves.get(token.tokenId) ?? 0n) === reserveBefore + amount,
    `${entity.name} runtime reserve credited ${amount} ${token.symbol}`,
  );
  ctx.supply.set(token.tokenId, (ctx.supply.get(token.tokenId) ?? 0n) + amount);
};

/**
 * A fee-on-transfer token can be listed (the chain cannot tell before a transfer),
 * but its deposit must revert: the Depository credits only an exact balance change.
 */
export const assertFeeOnTransferDepositReverts = async (ctx: LiveRegistrationContext): Promise<void> => {
  const amount = 1_000n * 10n ** 18n;
  const feeToken = await new FeeOnTransferERC20__factory(ctx.stranger).deploy(amount * 10n);
  await feeToken.waitForDeployment();
  const address = await feeToken.getAddress();
  await foundationRegisterExternalToken(ctx.jadapter.entityRegistry, {
    depository: ctx.jadapter.addresses.depository,
    tokenType: 0,
    contractAddress: address,
    externalTokenId: 0n,
  }, ctx.foundationKey);
  await syncChain(ctx.env, 3);
  const entry = committedRegistry(ctx.env).find(token => token.address.toLowerCase() === address.toLowerCase());
  assert(!!entry, 'fee-on-transfer token is listed');
  const wallet = signerWallet(ctx, ctx.alice.signer);
  // The stranger pays the transfer fee here; Alice receives 99%.
  await (await feeToken.transfer(wallet.address, amount)).wait();
  const walletBefore = await feeToken.balanceOf(wallet.address);
  await expectRevert('fee-on-transfer deposit', 'E3()', () => ctx.jadapter.externalTokenToReserve(
    getSignerPrivateKey(ctx.env, ctx.alice.signer), ctx.alice.id, address, walletBefore, { internalTokenId: entry.tokenId },
  ));
  await syncChain(ctx.env, 3);
  assert((await feeToken.balanceOf(wallet.address)) === walletBefore, 'fee-on-transfer wallet balance is untouched');
  assert((await feeToken.balanceOf(ctx.jadapter.addresses.depository)) === 0n, 'Depository holds no fee-on-transfer token');
  assert((await ctx.jadapter.getReserves(ctx.alice.id, entry.tokenId)) === 0n, 'no reserve credited for the reverted deposit');
  assert(
    (findReplica(ctx.env, ctx.alice.id)[1].state.reserves.get(entry.tokenId) ?? 0n) === 0n,
    'runtime reserve stays zero for the reverted deposit',
  );
};

/** Reserves + collateral per token equal what crossed the chain edge, on-chain and in every replica. */
export const assertConservation = async (ctx: LiveRegistrationContext, label: string): Promise<void> => {
  checkFullFinancialConservation(ctx.env, ctx.supply, `${NAME}:${label}`);
  await assertOnchainDepositoryParity(ctx.env, ctx.jadapter, [...ctx.supply.keys()], `${NAME}:${label}`);
};

export const registerOnRunningSystem = async (env: RuntimeReplica): Promise<LiveRegistrationContext> => {
  const boot = await bootProductionGenesis(env);
  const { jadapter, jurisdiction } = boot;
  const stranger = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, '9')), jadapter.provider);
  await fundGas(jadapter, stranger.address);
  // List first. Registering a numbered Entity now also lists CONTROL and DIVIDEND,
  // which would move these tokens out of the catalog slots this scenario exercises.
  const deployed = await deployStrangerTokens(stranger);
  await assertStrangerCannotList(jadapter, stranger, deployed[0]!.address);
  const [t18, t6, t8] = await listThroughFoundation({ env, ...boot }, deployed);
  if (!t18 || !t6 || !t8) throw new Error('LIVE_REGISTRATION_TOKEN_MISSING');

  const [hub, alice, bob] = await registerEntities(env, jadapter, [
    { name: 'Hub', signer: '2', position: { x: 0, y: -20, z: 0 } },
    { name: 'Alice', signer: '3', position: { x: -30, y: -40, z: 0 } },
    { name: 'Bob', signer: '4', position: { x: 30, y: -40, z: 0 } },
  ], jurisdiction);
  if (!hub || !alice || !bob) throw new Error('LIVE_REGISTRATION_ENTITY_MISSING');
  for (const entity of [hub, alice, bob]) await fundGas(jadapter, entity.signer);
  return { env, ...boot, stranger, hub, alice, bob, tokens: { t18, t6, t8 }, supply: new Map() };
};

