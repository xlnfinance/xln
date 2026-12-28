/** Test tokens of one network of the XLNC kind. Exercise the same listing and deposit paths used on a non-dev EVM. */
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import {
  getCreateAddress,
  keccak256,
  toBeHex,
  toQuantity,
  type Provider,
  type TransactionReceipt,
  type Wallet,
} from 'ethers';
import { prepareSignedBatch } from '../../../core/hanko/batch';
import { createJAdapter, type JAdapter, type JTokenInfo } from '../../../core/jurisdiction/adapter';
import { foundationRegisterExternalToken } from '../../../core/jurisdiction/adapter/operations/foundation-token-listing';
import { bindCompilerImmutables } from '../../../core/jurisdiction/adapter/stack-manager/compiler-bytecode';
import { decodeStackProtocolManifest } from '../../../core/jurisdiction/adapter/stack-manager/validation';
import { verifyStackProtocolBytecode } from '../../../core/jurisdiction/adapter/stack-manager/verification';
import { batchAddExternalTokenToReserve, initJBatch } from '../../../core/jurisdiction/machine/batch';
import {
  defaultTokensForJurisdiction,
  getDefaultTokenSupply,
} from '../../../core/jurisdiction/machine/config/default-tokens';
import { safeParse, safeStringify } from '../../../core/protocol/serialization';
import { isRecord } from '../../../core/support/boundary-guards';
import mock from '../../../frontend/static/contracts/ERC20Mock.json';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { rpcUrl, validatorProviders } from '../deploy';
import { agreedBlock, type Providers } from '../deployment-evidence';
import { POST_DEPLOY_NONCE } from '../deployment-sequence';
import { verifyPrototypeFoundation } from '../foundation';
import { BLOCK_PERIOD_SECONDS, CHAIN_ID, GAS_LIMIT, QBFT_MODULE_SHA256, XLNC, type Network } from '../network';
import { readGenesis, readLocalSigner } from '../network';

const FOUNDATION = toBeHex(1n, 32);
const WAIT_MS = 4 * BLOCK_PERIOD_SECONDS * 1000;
const stage = (name: string) => console.log(`XLNC_TOKENS_STAGE:${name}`);
export const catalog = defaultTokensForJurisdiction({ chainId: CHAIN_ID }).map(({ name, symbol, decimals }, i) => ({
  tokenId: i + 1,
  name,
  symbol,
  decimals,
  supply: getDefaultTokenSupply(decimals),
  deposit: 10n ** BigInt(decimals),
}));
const LISTING_NONCE = POST_DEPLOY_NONCE + catalog.length;

export function shouldResumeIssuance(next: number): boolean {
  if (next === POST_DEPLOY_NONCE) return false;
  if (next === LISTING_NONCE) return true;
  throw new Error(`XLNC_TOKENS_UNEXPECTED_NONCE:${next}`);
}

export async function readVerifiedDeployment(root: string, providers: Providers, network: Network = XLNC) {
  const genesis = await readGenesis(root, network);
  const raw = safeParse(await Bun.file(join(root, 'deployment.json')).text());
  const stack = decodeStackProtocolManifest(raw);
  if (
    !isRecord(raw) ||
    raw['network'] !== network.name ||
    raw['blockPeriodSeconds'] !== network.blockPeriodSeconds ||
    raw['capitalAuthorized'] !== 0 ||
    raw['blockGasLimit'] !== GAS_LIMIT ||
    raw['qbftModuleSha256'] !== QBFT_MODULE_SHA256 ||
    stack.chainId !== network.chainId ||
    stack.deployer !== genesis.deployer ||
    stack.foundationRecipient !== genesis.deployer
  )
    throw new Error('XLNC_TOKENS_DEVNET_ONLY');
  const height = raw['height'];
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1) throw new Error('XLNC_TOKENS_HEIGHT');
  const origin = await agreedBlock(providers, 0);
  const deployed = await agreedBlock(providers, height);
  if (
    raw['genesisHash'] !== origin.hash ||
    raw['hash'] !== deployed.hash ||
    raw['stateRoot'] !== deployed.stateRoot ||
    (await providers[0].getBlock(0))?.extraData !== genesis.extraData
  )
    throw new Error('XLNC_TOKENS_WRONG_CHAIN');
  for (const provider of providers) {
    if ((await provider.send('eth_chainId', [])) !== toQuantity(network.chainId))
      throw new Error('XLNC_TOKENS_FRESH_STACK_REQUIRED');
  }
  await verifyStackProtocolBytecode(providers[0], stack, 1);
  return { ...stack, genesisHash: origin.hash, height, validators: genesis.validators };
}

async function preflight(network: Network, root: string, providers: Providers, signer: Wallet) {
  const stack = await readVerifiedDeployment(root, providers, network);
  if (signer.address !== stack.deployer) throw new Error('XLNC_TOKENS_DEVNET_ONLY');
  const next = await providers[0].getTransactionCount(signer.address, 'latest');
  const resume = shouldResumeIssuance(next);
  for (const provider of providers) {
    if (
      (await provider.getTransactionCount(signer.address, 'latest')) !== next ||
      (await provider.getTransactionCount(signer.address, 'pending')) !== next
    )
      throw new Error('XLNC_TOKENS_FRESH_STACK_REQUIRED');
  }
  await verifyPrototypeFoundation(
    providers[0],
    await providers[0].getBlockNumber(),
    stack.contracts,
    signer.address,
    network.chainId,
  );
  if (await Bun.file(join(root, 'tokens.json')).exists()) throw new Error('XLNC_TOKENS_ALREADY_COMPLETE');
  if (resume && (await Bun.file(join(root, 'tokens.started')).text()) !== stack.genesisHash)
    throw new Error('XLNC_TOKENS_START_MISMATCH');
  return { ...stack, resume };
}

function proof(receipt: TransactionReceipt | null, sender: string, target: string | null) {
  if (
    !receipt ||
    receipt.status !== 1 ||
    receipt.from !== sender ||
    receipt.to !== target ||
    receipt.gasUsed <= 0n ||
    receipt.gasUsed > BigInt(GAS_LIMIT)
  )
    throw new Error('XLNC_TOKEN_RECEIPT');
  return {
    hash: receipt.hash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    gasUsed: Number(receipt.gasUsed),
  };
}

async function bounded<T>(pending: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`XLNC_TOKENS_TIMEOUT:${label}`)), WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function mined(provider: Provider, hash: string) {
  const deadline = performance.now() + WAIT_MS;
  while (performance.now() < deadline) {
    const receipt = await provider.getTransactionReceipt(hash);
    if (receipt) {
      if (receipt.hash !== hash) throw new Error(`XLNC_TOKEN_HASH:${hash}`);
      return receipt;
    }
    await Bun.sleep(1000);
  }
  throw new Error(`XLNC_TOKEN_RECEIPT_TIMEOUT:${hash}`);
}

// ERC20Mock's only immutable is tokenDecimals. Compare the full runtime including this slot.
export function expectedRuntime(decimals: number) {
  const [slot] = Object.keys(mock.immutableReferences);
  if (!slot || mock.bytecode !== ERC20Mock__factory.bytecode) throw new Error('XLNC_TOKEN_ARTIFACT');
  return bindCompilerImmutables(mock.deployedBytecode, mock, { [slot]: toBeHex(decimals) }, 'ERC20Mock');
}

async function issue(adapter: JAdapter, providers: Providers, owner: string, start: number, resume: boolean) {
  const factory = new ERC20Mock__factory(adapter.signer);
  const provider = providers[0];
  const hashes = new Map<string, string>();
  const definitions = catalog.map((token, i) => ({
    ...token,
    address: getCreateAddress({ from: owner, nonce: POST_DEPLOY_NONCE + i }),
  }));
  if (resume) {
    // Find candidate CREATEs by their mint events. The log alone is never sufficient.
    const logs = await provider.getLogs({
      address: definitions.map(t => t.address),
      fromBlock: start + 1,
      toBlock: 'latest',
      topics: [ERC20Mock__factory.createInterface().getEvent('Transfer').topicHash, toBeHex(0, 32), toBeHex(owner, 32)],
    });
    if (logs.length !== definitions.length) throw new Error('XLNC_TOKEN_MINT_COUNT');
    for (const log of logs) hashes.set(log.address, log.transactionHash);
  } else {
    // Submit all three in nonce order before awaiting inclusion.
    for (const [i, token] of definitions.entries()) {
      const nonce = POST_DEPLOY_NONCE + i;
      const contract = await factory.deploy(token.name, token.symbol, token.decimals, token.supply, { nonce });
      const hash = contract.deploymentTransaction()?.hash;
      if (!hash) throw new Error(`XLNC_TOKEN_DEPLOYMENT_MISSING:${token.symbol}`);
      hashes.set(token.address, hash);
      stage(`sent-create:${nonce}:${hash}`);
    }
  }
  const issued = await Promise.all(
    definitions.map(async (token, i) => {
      const hash = hashes.get(token.address);
      if (!hash) throw new Error(`XLNC_TOKEN_DEPLOYMENT_MISSING:${token.symbol}`);
      const receipt = await mined(provider, hash);
      const deploy = proof(receipt, owner, null);
      const tx = await provider.getTransaction(hash);
      const init = await factory.getDeployTransaction(token.name, token.symbol, token.decimals, token.supply);
      if (
        !tx ||
        tx.hash !== hash ||
        tx.from !== owner ||
        tx.to !== null ||
        tx.nonce !== POST_DEPLOY_NONCE + i ||
        tx.chainId !== BigInt(adapter.chainId) ||
        tx.value !== 0n ||
        tx.data !== init.data ||
        tx.blockHash !== receipt.blockHash ||
        receipt.blockNumber <= start ||
        receipt.contractAddress !== token.address
      )
        throw new Error(`XLNC_TOKEN_CREATE:${token.symbol}`);
      const contract = ERC20Mock__factory.connect(token.address, adapter.signer);
      if (
        (await provider.getCode(token.address)) !== expectedRuntime(token.decimals) ||
        (await contract.totalSupply()) !== token.supply ||
        (await contract.balanceOf(owner)) !== token.supply ||
        (await contract.allowance(owner, adapter.addresses.depository)) !== 0n
      )
        throw new Error(`XLNC_TOKEN_MINT:${token.symbol}`);
      return { ...token, contract, deploy };
    }),
  );
  for (const [blockHash, height] of new Map(issued.map(t => [t.deploy.blockHash, t.deploy.blockNumber]))) {
    if ((await agreedBlock(providers, height)).hash !== blockHash) throw new Error('XLNC_TOKEN_CREATE_BLOCK');
  }
  return issued;
}

type Issued = Awaited<ReturnType<typeof issue>>[number];

export function assertListing(
  token: Pick<Issued, 'address' | 'tokenId' | 'symbol' | 'name' | 'decimals'>,
  entry?: JTokenInfo,
) {
  if (
    !entry ||
    entry.tokenId !== token.tokenId ||
    entry.tokenType !== 0 ||
    entry.externalTokenId !== 0n ||
    entry.address !== token.address ||
    entry.symbol !== token.symbol ||
    entry.name !== token.name ||
    entry.decimals !== token.decimals
  )
    throw new Error(`XLNC_TOKEN_REGISTRY:${token.symbol}`);
}

async function authorize(adapter: JAdapter, signer: Wallet, tokens: Issued[]) {
  const { depository, entityRegistry } = adapter.addresses;
  const listed = [];
  // Each authorization reads the Foundation action nonce committed by the preceding listing.
  for (const token of tokens) {
    const eoaNonce = LISTING_NONCE + listed.length;
    stage(`listing:${token.symbol}:${eoaNonce}`);
    const receipt = await bounded(
      foundationRegisterExternalToken(
        adapter.entityRegistry,
        {
          depository,
          tokenType: 0,
          contractAddress: token.address,
          externalTokenId: 0n,
        },
        signer.privateKey,
      ),
      `listing:${token.symbol}`,
    );
    const nonce = await adapter.entityRegistry.entityActionNonces(FOUNDATION, { blockTag: receipt.blockNumber });
    if (nonce !== BigInt(token.tokenId) || (await adapter.provider.getTransaction(receipt.hash))?.nonce !== eoaNonce)
      throw new Error('XLNC_TOKEN_ACTION_NONCE');
    const register = { ...proof(receipt, signer.address, entityRegistry), actionNonce: Number(nonce) };
    listed.push({ ...token, register });
    stage(`listed:${token.symbol}:${receipt.hash}`);
  }
  stage('approving');
  const registry = await adapter.getTokenRegistry(true);
  if (registry.length !== tokens.length) throw new Error('XLNC_TOKEN_COUNT');
  const pending = [];
  for (const [index, token] of listed.entries()) {
    assertListing(
      token,
      registry.find(entry => entry.tokenId === token.tokenId),
    );
    const nonce = LISTING_NONCE + tokens.length + index;
    const tx = await token.contract.approve(depository, token.deposit, { nonce });
    stage(`sent-approve:${nonce}:${tx.hash}`);
    pending.push({ token, tx });
  }
  return Promise.all(
    pending.map(async ({ token, tx }) => ({
      ...token,
      approve: proof(await mined(adapter.provider, tx.hash), signer.address, token.address),
    })),
  );
}

type Approved = Awaited<ReturnType<typeof authorize>>[number];

async function deposit(adapter: JAdapter, signer: Wallet, tokens: Approved[]) {
  const state = initJBatch();
  for (const token of tokens) {
    batchAddExternalTokenToReserve(state, FOUNDATION, token.address, token.deposit, 0, 0n, token.tokenId);
  }
  const { encodedBatch, hankoData, nextNonce, batchHash } = prepareSignedBatch(
    state.batch,
    FOUNDATION,
    signer.privateKey,
    BigInt(adapter.chainId),
    adapter.addresses.depository,
    await adapter.depository.entityNonces(FOUNDATION),
  );
  const result = await adapter.processBatch(FOUNDATION, encodedBatch, hankoData, nextNonce);
  const receipt = proof(
    await adapter.provider.getTransactionReceipt(result.txHash),
    signer.address,
    adapter.addresses.depository,
  );
  if (
    result.blockNumber !== receipt.blockNumber ||
    !result.events.some(event => event.name === 'HankoBatchProcessed' && event.args['batchHash'] === batchHash) ||
    result.events.filter(event => event.name === 'ReserveUpdated').length !== tokens.length
  )
    throw new Error('XLNC_TOKEN_DEPOSIT_EVENTS');
  return { ...receipt, batchHash, entityId: FOUNDATION };
}

type Balances = {
  supply: bigint;
  walletBalance: bigint;
  depositoryBalance: bigint;
  reserveBalance: bigint;
  allowance: bigint;
};
export function assertAccounting(token: Pick<Issued, 'symbol' | 'supply' | 'deposit'>, actual: Balances) {
  if (
    actual.supply !== token.supply ||
    actual.walletBalance !== token.supply - token.deposit ||
    actual.depositoryBalance !== token.deposit ||
    actual.reserveBalance !== token.deposit ||
    actual.allowance !== 0n
  )
    throw new Error(`XLNC_TOKEN_ACCOUNTING:${token.symbol}`);
}

async function verifyBalances(adapter: JAdapter, owner: string, token: Approved, height: number) {
  const { contract, tokenId, symbol, name, decimals, address, deposit, deploy, register, approve } = token;
  const vault = adapter.addresses.depository;
  const at = { blockTag: height };
  const [code, supply, walletBalance, depositoryBalance, reserveBalance, allowance] = await Promise.all([
    adapter.provider.getCode(address, height),
    contract.totalSupply(at),
    contract.balanceOf(owner, at),
    contract.balanceOf(vault, at),
    adapter.depository._reserves(FOUNDATION, tokenId, at),
    contract.allowance(owner, vault, at),
  ]);
  if (code === '0x') throw new Error(`XLNC_TOKEN_MISSING_CODE:${symbol}`);
  assertAccounting(token, { supply, walletBalance, depositoryBalance, reserveBalance, allowance });
  return {
    tokenId,
    symbol,
    name,
    decimals,
    address,
    codeHash: keccak256(code),
    supply: supply.toString(),
    deposit: deposit.toString(),
    walletBalance: walletBalance.toString(),
    depositoryBalance: depositoryBalance.toString(),
    reserveBalance: reserveBalance.toString(),
    allowance: allowance.toString(),
    receipts: { deploy, register, approve },
  };
}

export async function deployTestTokens(network: Network, root: string, providers: Providers) {
  stage('preflight');
  // Core loads this native signer from the host's working directory on the first Foundation authorization.
  // Check it before deploying anything. The JS bundle alone does not include a native addon.
  createRequire(resolve('package.json'))('secp256k1/bindings');
  stage('signer-ready');
  const signer = await readLocalSigner(root);
  const {
    contracts,
    entityRegistryDeploymentBlock,
    genesisHash,
    deployer,
    resume,
    height: start,
  } = await preflight(network, root, providers, signer);
  const { entityRegistry, depository } = contracts;
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId: network.chainId,
    rpcUrl: rpcUrl(network, 0),
    privateKey: signer.privateKey,
    fromReplica: { chainId: network.chainId, contracts, entityRegistryDeploymentBlock },
    txWaitTimeoutMs: WAIT_MS,
  });
  try {
    if (
      catalog.length !== 3 ||
      (await adapter.depository.getTokensLength()) !== 1n ||
      (await adapter.entityRegistry.entityActionNonces(FOUNDATION)) !== 0n ||
      (await adapter.depository.entityNonces(FOUNDATION)) !== 0n
    )
      throw new Error('XLNC_NOT_EMPTY');
    if (!resume) await writeFile(join(root, 'tokens.started'), genesisHash, { flag: 'wx', mode: 0o600 });
    stage(resume ? `resume-create:${LISTING_NONCE}` : `issue:${POST_DEPLOY_NONCE}`);
    const issued = await issue(adapter, providers, signer.address, start, resume);
    if ((await adapter.provider.getTransactionCount(signer.address, 'pending')) !== LISTING_NONCE)
      throw new Error('XLNC_TOKEN_LISTING_NONCE');
    stage('creates-verified');
    const approved = await authorize(adapter, signer, issued);
    stage('approved');
    stage('depositing');
    const batchReceipt = await deposit(adapter, signer, approved);
    stage(`deposited:${batchReceipt.hash}`);
    const height = batchReceipt.blockNumber;
    const identity = await agreedBlock(providers, height);
    if (identity.hash !== batchReceipt.blockHash) throw new Error('XLNC_TOKEN_DEPOSIT_BLOCK');
    const tokens = await Promise.all(approved.map(token => verifyBalances(adapter, deployer, token, height)));
    const report = {
      network: network.name,
      chainId: network.chainId,
      genesisHash,
      deployer,
      entityRegistry,
      depository,
      height,
      ...identity,
      batchReceipt,
      tokens,
      capitalAuthorized: 0,
    };
    await writeFile(join(root, 'tokens.json'), safeStringify(report, 2), { flag: 'wx', mode: 0o600 });
    console.log(`XLNC_TOKENS_VERIFIED:${join(root, 'tokens.json')}`);
  } finally {
    await adapter.close();
    await adapter.provider.destroy();
  }
}

if (import.meta.main) {
  const directory = Bun.argv[2];
  if (Bun.argv.length !== 3 || !directory) throw new Error('Usage: bun --no-env-file tools/xlnc/reserve-payments/tokens.ts <dir>');
  const providers = validatorProviders();
  try {
    await deployTestTokens(XLNC, resolve(directory), providers);
  } finally {
    await Promise.all(providers.map(provider => provider.destroy()));
  }
}
