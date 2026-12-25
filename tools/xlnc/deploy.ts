import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isHexString, toQuantity, type Wallet, type JsonRpcProvider } from 'ethers';
import { createJAdapter, createXlnJsonRpcProvider } from '../../core/jurisdiction/adapter';
import { safeStringify } from '../../core/protocol/serialization';
import { isRecord } from '../../core/support/boundary-guards';
import {
  BESU_VERSION,
  GAS_LIMIT,
  GENESIS_BALANCE,
  QBFT_MODULE_SHA256,
  enodeSigner,
  readGenesis,
  readLocalSigner,
  rpcPort,
  XLNC,
  type Network,
} from './network';
import { verifyPrototypeFoundation } from './foundation';
import { agreedBlock, readDeploymentEvidence, type Providers } from './deployment-evidence';

export const rpcUrl = (network: Network, node: number) => `http://127.0.0.1:${rpcPort(network, node)}`;
export const providerFor = (network: Network, node: number) =>
  createXlnJsonRpcProvider(rpcUrl(network, node), network.chainId);
export const validatorProviders = () =>
  [providerFor(XLNC, 0), providerFor(XLNC, 1), providerFor(XLNC, 2), providerFor(XLNC, 3)] as const;
export const genesisProviders = (network: Network): Providers => [
  providerFor(network, 0),
  ...Array.from({ length: network.validators - 1 }, (_, i) => providerFor(network, i + 1)),
];
type Genesis = Awaited<ReturnType<typeof readGenesis>>;
type Signer = Pick<Wallet, 'address' | 'privateKey'>;

async function preflight(network: Network, provider: JsonRpcProvider, genesis: Genesis) {
  const [chain, block, info, validators]: unknown[] = await Promise.all([
    provider.send('eth_chainId', []),
    provider.send('eth_getBlockByNumber', ['0x0', false]),
    provider.send('admin_nodeInfo', []),
    provider.send('qbft_getValidatorsByBlockNumber', ['latest']),
  ]);
  if (
    chain !== toQuantity(network.chainId) ||
    !isRecord(block) ||
    !isHexString(block['hash'], 32) ||
    block['extraData'] !== genesis.extraData ||
    block['gasLimit'] !== toQuantity(GAS_LIMIT) ||
    (await provider.getBalance(genesis.deployer, 0)) !== GENESIS_BALANCE
  )
    throw new Error('XLNC_RPC_GENESIS_MISMATCH');
  if (
    !isRecord(info) ||
    typeof info['name'] !== 'string' ||
    !info['name'].startsWith(BESU_VERSION) ||
    typeof info['enode'] !== 'string'
  )
    throw new Error('XLNC_RPC_CLIENT_MISMATCH');
  const validator = enodeSigner(info['enode']);
  if (
    !genesis.validators.includes(validator) ||
    !Array.isArray(validators) ||
    validators.length !== genesis.validators.length ||
    genesis.validators.some(a => !validators.some((v: unknown) => typeof v === 'string' && v.toLowerCase() === a))
  )
    throw new Error('XLNC_RPC_VALIDATOR_MISMATCH');
  return { hash: block['hash'], validator };
}

export async function verifyValidators(providers: Providers, genesis: Genesis, network: Network = XLNC) {
  const nodes = await Promise.all(providers.map(p => preflight(network, p, genesis)));
  const genesisHash = nodes[0]?.hash;
  if (
    !genesisHash ||
    nodes.some(n => n.hash !== genesisHash) ||
    new Set(nodes.map(n => n.validator)).size !== providers.length
  )
    throw new Error('XLNC_INCONSISTENT_VALIDATORS');
  return genesisHash;
}

async function deploy(network: Network, signer: Signer) {
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId: network.chainId,
    rpcUrl: rpcUrl(network, 0),
    privateKey: signer.privateKey,
  });
  try {
    await adapter.deployStack();
    if ((await adapter.depository.getTokensLength()) !== 1n)
      throw new Error('XLNC_NON_DEV_STACK_CREATED_BOOTSTRAP_ASSETS');
    return adapter.addresses;
  } finally {
    await adapter.close();
    adapter.provider?.destroy();
  }
}

// Local disposable networks only. Leave a marker even on partial failure to prevent a second sequence of CREATEs.
export async function deployOnce(
  root: string,
  network: Network,
  providers: Providers,
  signer: Signer,
) {
  const genesis = await readGenesis(root, network);
  if (signer.address !== genesis.deployer) throw new Error('XLNC_WRONG_DEPLOYER');
  const output = join(root, 'deployment.json');
  if (await Bun.file(output).exists()) throw new Error('XLNC_ALREADY_DEPLOYED');
  const genesisHash = await verifyValidators(providers, genesis, network);
  await Promise.all(providers.map(async p => {
    if ((await p.getTransactionCount(signer.address, 'pending')) !== 0) throw new Error('XLNC_SIGNER_ALREADY_USED');
  }));
  const first = (await providers[0].getBlockNumber()) + 1;
  await writeFile(join(root, 'deployment.started'), genesisHash, { flag: 'wx', mode: 0o600 });
  const addresses = await deploy(network, signer);
  const height = await providers[0].getBlockNumber();
  const identity = await agreedBlock(providers, height);
  const evidence = await readDeploymentEvidence(network, providers, first, height, signer.address);
  const foundation = await verifyPrototypeFoundation(
    providers[0],
    height,
    addresses,
    signer.address,
    network.chainId,
  );
  if (
    foundation.entityRegistry !== evidence.contracts.entityRegistry ||
    foundation.depository !== evidence.contracts.depository
  )
    throw new Error('XLNC_STACK_BINDING_MISMATCH');
  const manifest = {
    network: network.name,
    genesisHash,
    qbftModuleSha256: QBFT_MODULE_SHA256,
    validators: genesis.validators,
    blockGasLimit: GAS_LIMIT,
    blockPeriodSeconds: network.blockPeriodSeconds,
    height,
    ...identity,
    ...evidence,
    foundation,
    capitalAuthorized: 0,
  };
  await writeFile(output, safeStringify(manifest, 2), { flag: 'wx', mode: 0o600 });
  return manifest;
}

type DeployedStack = Pick<
  Awaited<ReturnType<typeof readDeploymentEvidence>>,
  'contracts' | 'entityRegistryDeploymentBlock'
>;

/** The configuration file of a wallet or a hub with exactly this network in it. */
export function jurisdictionsFile(
  settings: Readonly<{ name: string; chainId: number; blockTimeMs: number; rpc: string; currency: string }>,
  version: string,
  { contracts, entityRegistryDeploymentBlock }: DeployedStack,
) {
  const { entityRegistry, depository, account, clauseEvaluator, hankoVerifier } = contracts;
  return {
    version,
    lastUpdated: new Date().toISOString(),
    defaults: {
      timeout: 30000,
      retryAttempts: 3,
      gasLimit: GAS_LIMIT,
      // The same policy as in our own configuration. Without one a wallet keeps payments paused after sign-up.
      rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10_000, maxFee: 15 },
    },
    jurisdictions: {
      [settings.name]: {
        ...settings,
        mode: 'rpc',
        primary: true,
        explorer: settings.rpc,
        status: 'active',
        entityRegistryDeploymentBlock,
        contracts: { entityRegistry, depository, account, clauseEvaluator, hankoVerifier },
      },
    },
  };
}

if (import.meta.main) {
  const directory = Bun.argv[2];
  if (!directory || Bun.argv.length !== 3)
    throw new Error('Usage: bun --no-env-file tools/xlnc/deploy.ts <devnet-dir>');
  const root = resolve(directory);
  const signer = await readLocalSigner(root);
  const providers = validatorProviders();
  try {
    await deployOnce(root, XLNC, providers, signer);
    console.log(`XLNC_DEPLOYMENT_VERIFIED:${join(root, 'deployment.json')}`);
  } finally {
    providers.forEach(p => p.destroy());
  }
}
