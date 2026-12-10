/**
 * Verifies receipts and exact linked runtime bytecode before local discovery.
 * Artifact link references are resolved from the manifest; a mismatched byte
 * outside those compiler-declared slots rejects the deployment. [99/100]
 */

import { Interface, JsonRpcProvider, keccak256 } from 'ethers';
import { readFile } from 'node:fs/promises';
import { isRecord } from '../../../support/boundary-guards';
import type { JurisdictionStackManifest, StackContractName, StackProtocolManifest } from './types';
import { bindCompilerImmutables, readCompilerBytecodeEvidence } from './compiler-bytecode';

type LinkReference = Readonly<{ start: number; length: number }>;
type Artifact = Readonly<{
  deployedBytecode: string;
  deployedLinkReferences: Readonly<Record<string, Readonly<Record<string, readonly LinkReference[]>>>>;
}>;

type ArtifactDescriptor = Readonly<{ path: string; sourceName: string; contractName: string }>;

export const STACK_ARTIFACTS: Readonly<Record<StackContractName, ArtifactDescriptor>> = {
  account: { path: 'solidity/Court.sol/Court.json', sourceName: 'solidity/Court.sol', contractName: 'Court' },
  depositoryBounds: { path: 'solidity/DepositoryBounds.sol/DepositoryBounds.json', sourceName: 'solidity/DepositoryBounds.sol', contractName: 'DepositoryBounds' },
  hashLadderRegistry: { path: 'solidity/HashLadderRegistry.sol/HashLadderRegistry.json', sourceName: 'solidity/HashLadderRegistry.sol', contractName: 'HashLadderRegistry' },
  nftCustody: { path: 'solidity/custody/NftCustody.sol/NftCustody.json', sourceName: 'solidity/custody/NftCustody.sol', contractName: 'NftCustody' },
  hankoVerifier: { path: 'solidity/HankoVerifier.sol/HankoVerifier.json', sourceName: 'solidity/HankoVerifier.sol', contractName: 'HankoVerifier' },
  entityRegistry: { path: 'solidity/EntityRegistry.sol/EntityRegistry.json', sourceName: 'solidity/EntityRegistry.sol', contractName: 'EntityRegistry' },
  depository: { path: 'solidity/Depository.sol/Depository.json', sourceName: 'solidity/Depository.sol', contractName: 'Depository' },
  clauseEvaluator: { path: 'solidity/ClauseEvaluator.sol/ClauseEvaluator.json', sourceName: 'solidity/ClauseEvaluator.sol', contractName: 'ClauseEvaluator' },
};

const LIBRARY_ADDRESSES: Readonly<Record<string, StackContractName>> = {
  Court: 'account',
  DepositoryBounds: 'depositoryBounds',
  HashLadderRegistry: 'hashLadderRegistry',
  NftCustody: 'nftCustody',
  HankoVerifier: 'hankoVerifier',
};

const SOLIDITY_LIBRARY_NAMES = new Set<StackContractName>([
  'account', 'depositoryBounds', 'hashLadderRegistry', 'nftCustody', 'hankoVerifier',
]);

/**
 * Depository.registerExternalToken is callable only by the EntityRegistry; the
 * canonical stablecoin listing is EntityRegistry.foundationRegisterExternalToken
 * authorized by a Foundation Hanko. Hanko bytes and the action nonce vary per
 * deployment, so only the listing arguments are pinned.
 */
const FOUNDATION_TOKEN_LISTING_INTERFACE = new Interface([
  'function foundationRegisterExternalToken(address depository,uint8 tokenType,address contractAddress,uint256 externalTokenId,bytes hankoData,uint256 actionNonce)',
]);

type StablecoinRegistrationTransaction = Readonly<{
  from: string;
  to: string | null;
  data: string;
}>;

export const assertCanonicalStablecoinRegistration = (
  transaction: StablecoinRegistrationTransaction,
  manifest: JurisdictionStackManifest,
): void => {
  if (transaction.from.toLowerCase() !== manifest.deployer.toLowerCase()) {
    throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_SENDER_MISMATCH');
  }
  if ((transaction.to || '').toLowerCase() !== manifest.contracts.entityRegistry.toLowerCase()) {
    throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_TARGET_MISMATCH');
  }
  let decoded;
  try {
    decoded = FOUNDATION_TOKEN_LISTING_INTERFACE.decodeFunctionData('foundationRegisterExternalToken', transaction.data);
  } catch {
    throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_CALLDATA_MISMATCH');
  }
  const [depository, tokenType, contractAddress, externalTokenId] = decoded;
  if (
    String(depository).toLowerCase() !== manifest.contracts.depository.toLowerCase() ||
    BigInt(tokenType) !== 0n ||
    String(contractAddress).toLowerCase() !== manifest.registeredTokens.USDT.address.toLowerCase() ||
    BigInt(externalTokenId) !== 0n
  ) {
    throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_CALLDATA_MISMATCH');
  }
};

const artifactUrl = (path: string): URL =>
  new URL(`../../../../jurisdictions/artifacts/${path}`, import.meta.url);
const buildInfoUrl = new URL('../../../../jurisdictions/artifacts/build-info/', import.meta.url);

const decodeArtifact = (value: unknown, name: string): Artifact => {
  if (!isRecord(value) || typeof value['deployedBytecode'] !== 'string' || !isRecord(value['deployedLinkReferences'])) {
    throw new Error(`STACK_MANAGER_ARTIFACT_INVALID:${name}`);
  }
  const deployedLinkReferences: Record<string, Record<string, readonly LinkReference[]>> = {};
  for (const [sourceName, rawLibraries] of Object.entries(value['deployedLinkReferences'])) {
    if (!isRecord(rawLibraries)) throw new Error(`STACK_MANAGER_ARTIFACT_LINKS_INVALID:${name}:${sourceName}`);
    const libraries: Record<string, readonly LinkReference[]> = {};
    for (const [libraryName, rawReferences] of Object.entries(rawLibraries)) {
      if (!Array.isArray(rawReferences)) throw new Error(`STACK_MANAGER_ARTIFACT_LINKS_INVALID:${name}:${libraryName}`);
      libraries[libraryName] = rawReferences.map((rawReference, index) => {
        if (!isRecord(rawReference)) throw new Error(`STACK_MANAGER_ARTIFACT_LINK_INVALID:${name}:${libraryName}:${index}`);
        const start = rawReference['start'];
        const length = rawReference['length'];
        if (!Number.isSafeInteger(start) || Number(start) < 0 || !Number.isSafeInteger(length) || Number(length) <= 0) {
          throw new Error(`STACK_MANAGER_ARTIFACT_LINK_INVALID:${name}:${libraryName}:${index}`);
        }
        return { start: Number(start), length: Number(length) };
      });
    }
    deployedLinkReferences[sourceName] = libraries;
  }
  return { deployedBytecode: value['deployedBytecode'], deployedLinkReferences };
};

const readArtifact = async (name: StackContractName): Promise<Artifact> => {
  const value: unknown = JSON.parse(await readFile(artifactUrl(STACK_ARTIFACTS[name].path), 'utf8'));
  return decodeArtifact(value, name);
};

const linkExpectedBytecode = (
  artifact: Artifact,
  manifest: StackProtocolManifest,
  name: StackContractName,
): string => {
  let linked = artifact.deployedBytecode.toLowerCase();
  for (const libraries of Object.values(artifact.deployedLinkReferences)) {
    for (const [libraryName, references] of Object.entries(libraries)) {
      const contractName = LIBRARY_ADDRESSES[libraryName];
      if (!contractName) throw new Error(`STACK_MANAGER_LINK_LIBRARY_UNKNOWN:${name}:${libraryName}`);
      const address = manifest.contracts[contractName].slice(2).toLowerCase();
      for (const reference of references) {
        if (reference.length !== 20) throw new Error(`STACK_MANAGER_LINK_LENGTH_INVALID:${name}:${libraryName}`);
        const start = 2 + reference.start * 2;
        linked = `${linked.slice(0, start)}${address}${linked.slice(start + reference.length * 2)}`;
      }
    }
  }
  return linked;
};

const describeBytecodeMismatch = (actual: string, expected: string): string => {
  const limit = Math.min(actual.length, expected.length);
  let offset = 0;
  while (offset < limit && actual[offset] === expected[offset]) offset += 1;
  return `nibble=${offset}:actualLength=${actual.length}:expectedLength=${expected.length}`;
};

export const verifyStackProtocolBytecode = async (
  provider: JsonRpcProvider,
  manifest: StackProtocolManifest,
  confirmations: number,
) => {
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) throw new Error('STACK_MANAGER_CONFIRMATIONS_INVALID');
  const results = [];
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== manifest.chainId) throw new Error('STACK_MANAGER_MANIFEST_CHAIN_ID_MISMATCH');
  const names = Object.keys(STACK_ARTIFACTS) as StackContractName[];
  for (const name of names) {
    const deployment = manifest.evmContracts[name];
    if (!deployment) throw new Error(`STACK_MANAGER_DEPLOYMENT_MISSING:${name}`);
    const receipt = await provider.getTransactionReceipt(deployment.transactionHash);
    if (!receipt || receipt.status !== 1 || receipt.blockNumber !== deployment.deploymentBlock) {
      throw new Error(`STACK_MANAGER_RECEIPT_INVALID:${name}`);
    }
    const depth = await receipt.confirmations();
    if (depth < confirmations) throw new Error(`STACK_MANAGER_RECEIPT_NOT_FINAL:${name}:${depth}:${confirmations}`);
    if ((receipt.contractAddress || '').toLowerCase() !== deployment.address.toLowerCase()) {
      throw new Error(`STACK_MANAGER_RECEIPT_ADDRESS_MISMATCH:${name}`);
    }
    const code = (await provider.getCode(deployment.address, receipt.blockNumber)).toLowerCase();
    const linked = linkExpectedBytecode(await readArtifact(name), manifest, name);
    const descriptor = STACK_ARTIFACTS[name];
    const compilerEvidence = await readCompilerBytecodeEvidence(
      buildInfoUrl,
      descriptor.sourceName,
      descriptor.contractName,
    );
    const immutableValues = {
      ...(SOLIDITY_LIBRARY_NAMES.has(name) && compilerEvidence.immutableReferences['library_deploy_address']
        ? { library_deploy_address: deployment.address }
        : {}),
      ...(name === 'entityRegistry' ? { foundationDeployer: manifest.foundationRecipient } : {}),
      ...(name === 'depository'
        ? {
            entityRegistry: manifest.contracts.entityRegistry,
            clauseEvaluator: manifest.contracts.clauseEvaluator,
            admin: manifest.deployer,
          }
        : {}),
    };
    const expected = bindCompilerImmutables(
      linked,
      compilerEvidence,
      immutableValues,
      name,
    );
    if (code !== expected) {
      throw new Error(`STACK_MANAGER_BYTECODE_MISMATCH:${name}:${describeBytecodeMismatch(code, expected)}`);
    }
    results.push({ name, ...deployment, runtimeCodeHash: keccak256(code) });
  }
  return results;
};

export const verifyJurisdictionStack = async (
  provider: JsonRpcProvider,
  manifest: JurisdictionStackManifest,
  confirmations: number,
): Promise<void> => {
  await verifyStackProtocolBytecode(provider, manifest, confirmations);
  const registration = manifest.evmContracts.stablecoinRegistration;
  const registrationTransaction = await provider.getTransaction(registration.transactionHash);
  if (!registrationTransaction) throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_TX_MISSING');
  assertCanonicalStablecoinRegistration(registrationTransaction, manifest);
  const registrationReceipt = await provider.getTransactionReceipt(registration.transactionHash);
  if (
    !registrationReceipt ||
    registrationReceipt.status !== 1 ||
    registrationReceipt.blockNumber !== registration.blockNumber ||
    (registrationReceipt.to || '').toLowerCase() !== manifest.contracts.entityRegistry.toLowerCase()
  ) throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_RECEIPT_INVALID');
  if (await registrationReceipt.confirmations() < confirmations) {
    throw new Error('STACK_MANAGER_STABLECOIN_REGISTRATION_NOT_FINAL');
  }
  const stablecoinDeployment = manifest.evmContracts.stablecoin;
  if (stablecoinDeployment) {
    const receipt = await provider.getTransactionReceipt(stablecoinDeployment.transactionHash);
    if (
      !receipt || receipt.status !== 1 || receipt.blockNumber !== stablecoinDeployment.deploymentBlock ||
      (receipt.contractAddress || '').toLowerCase() !== stablecoinDeployment.address.toLowerCase()
    ) throw new Error('STACK_MANAGER_TEST_STABLECOIN_RECEIPT_INVALID');
    if (await receipt.confirmations() < confirmations) throw new Error('STACK_MANAGER_TEST_STABLECOIN_NOT_FINAL');
    const artifactValue: unknown = JSON.parse(await readFile(
      artifactUrl('solidity/ERC20Mock.sol/ERC20Mock.json'),
      'utf8',
    ));
    const artifact = decodeArtifact(artifactValue, 'stablecoin');
    const code = (await provider.getCode(stablecoinDeployment.address, receipt.blockNumber)).toLowerCase();
    const stablecoinExpected = bindCompilerImmutables(
      artifact.deployedBytecode.toLowerCase(),
      await readCompilerBytecodeEvidence(
        buildInfoUrl,
        'solidity/ERC20Mock.sol',
        'ERC20Mock',
      ),
      { tokenDecimals: '0x06' },
      'stablecoin',
    );
    if (code !== stablecoinExpected) {
      throw new Error('STACK_MANAGER_TEST_STABLECOIN_BYTECODE_MISMATCH');
    }
  }
};
