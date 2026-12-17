import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { computeAddress, isHexString, toQuantity, type Wallet, type JsonRpcProvider } from 'ethers';
import { createJAdapter, createXlnJsonRpcProvider } from '../../core/jurisdiction/adapter';
import { safeStringify } from '../../core/protocol/serialization';
import { isRecord } from '../../core/support/boundary-guards';
import {
  BESU_VERSION,
  BLOCK_PERIOD_SECONDS,
  CHAIN_ID,
  GAS_LIMIT,
  GENESIS_BALANCE,
  QBFT_MODULE_SHA256,
  RPC_PORTS,
  readGenesis,
  readLocalSigner,
  type Profile,
  type ValidatorIndex,
} from './network';
import { verifyPrototypeFoundation } from './foundation';
import { agreedBlock, readDeploymentEvidence } from './deployment-evidence';

const rpc = (i: ValidatorIndex) => `http://127.0.0.1:${RPC_PORTS[i]}`;
const providerFor = (i: ValidatorIndex) => createXlnJsonRpcProvider(rpc(i), CHAIN_ID);
export const validatorProviders = () => [providerFor(0), providerFor(1), providerFor(2), providerFor(3)] as const;
type Genesis = Awaited<ReturnType<typeof readGenesis>>;
type Signer = Pick<Wallet, 'address' | 'privateKey'>;

async function preflight(provider: JsonRpcProvider, genesis: Genesis) {
  const [chain, block, info, validators]: unknown[] = await Promise.all([
    provider.send('eth_chainId', []),
    provider.send('eth_getBlockByNumber', ['0x0', false]),
    provider.send('admin_nodeInfo', []),
    provider.send('qbft_getValidatorsByBlockNumber', ['latest']),
  ]);
  if (
    chain !== toQuantity(CHAIN_ID) ||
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
  const key = /^enode:\/\/([a-f0-9]{128})@/i.exec(info['enode'])?.[1];
  const validator = key && computeAddress('0x04' + key).toLowerCase();
  if (
    !validator ||
    !genesis.validators.includes(validator) ||
    !Array.isArray(validators) ||
    validators.length !== genesis.validators.length ||
    genesis.validators.some(a => !validators.some((v: unknown) => typeof v === 'string' && v.toLowerCase() === a))
  )
    throw new Error('XLNC_RPC_VALIDATOR_MISMATCH');
  return { hash: block['hash'], validator };
}

export async function verifyValidators(providers: ReturnType<typeof validatorProviders>, genesis: Genesis) {
  const nodes = await Promise.all(providers.map(p => preflight(p, genesis)));
  const genesisHash = nodes[0]?.hash;
  if (
    !genesisHash ||
    nodes.some(n => n.hash !== genesisHash) ||
    new Set(nodes.map(n => n.validator)).size !== providers.length
  )
    throw new Error('XLNC_INCONSISTENT_VALIDATORS');
  return genesisHash;
}

async function deploy(signer: Signer) {
  const adapter = await createJAdapter({
    mode: 'rpc',
    chainId: CHAIN_ID,
    rpcUrl: rpc(0),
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
  profile: Profile,
  providers: ReturnType<typeof validatorProviders>,
  signer: Signer,
) {
  const genesis = await readGenesis(root, profile);
  if (signer.address !== genesis.deployer) throw new Error('XLNC_WRONG_DEPLOYER');
  const output = join(root, 'deployment.json');
  if (await Bun.file(output).exists()) throw new Error('XLNC_ALREADY_DEPLOYED');
  const genesisHash = await verifyValidators(providers, genesis);
  await Promise.all(providers.map(async p => {
    if ((await p.getTransactionCount(signer.address, 'pending')) !== 0) throw new Error('XLNC_SIGNER_ALREADY_USED');
  }));
  const first = (await providers[0].getBlockNumber()) + 1;
  await writeFile(join(root, 'deployment.started'), genesisHash, { flag: 'wx', mode: 0o600 });
  const addresses = await deploy(signer);
  const height = await providers[0].getBlockNumber();
  const identity = await agreedBlock(providers, height);
  const evidence = await readDeploymentEvidence(providers, first, height, signer.address);
  const foundation = await verifyPrototypeFoundation(providers[0], height, addresses, signer.address);
  if (
    foundation.entityRegistry !== evidence.contracts.entityRegistry ||
    foundation.depository !== evidence.contracts.depository
  )
    throw new Error('XLNC_STACK_BINDING_MISMATCH');
  const manifest = {
    network: `xlnc-local-${profile}`,
    genesisHash,
    qbftModuleSha256: QBFT_MODULE_SHA256,
    validators: genesis.validators,
    blockGasLimit: GAS_LIMIT,
    blockPeriodSeconds: profile === 'devnet' ? BLOCK_PERIOD_SECONDS : 1,
    height,
    ...identity,
    ...evidence,
    foundation,
    capitalAuthorized: 0,
  };
  await writeFile(output, safeStringify(manifest, 2), { flag: 'wx', mode: 0o600 });
  return manifest;
}

if (import.meta.main) {
  const directory = Bun.argv[2];
  if (!directory || Bun.argv.length !== 3)
    throw new Error('Usage: bun --no-env-file tools/xlnc/deploy.ts <devnet-dir>');
  const root = resolve(directory);
  const signer = await readLocalSigner(root);
  const providers = validatorProviders();
  try {
    await deployOnce(root, 'devnet', providers, signer);
    console.log(`XLNC_DEPLOYMENT_VERIFIED:${join(root, 'deployment.json')}`);
  } finally {
    providers.forEach(p => p.destroy());
  }
}
