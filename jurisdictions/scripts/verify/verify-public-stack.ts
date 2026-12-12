#!/usr/bin/env bun

import { readFileSync } from 'node:fs';
import { STACK_ARTIFACTS } from '../../../core/jurisdiction/adapter/stack-manager/verification';
import { resolve } from 'node:path';
import { verifyEvmDeploymentBytecode } from '../../../core/scripts/operations/production/verify-evm-deployment-bytecode';
import { safeStringify } from '../../../core/protocol/serialization';
import { verifyEntityRegistryGovernanceDomains } from './entity-registry-domains';

type BuildInfo = Readonly<{
  solcLongVersion: string;
  id: string;
  input: { sources: Record<string, unknown> };
}>;

type DeploymentEvidence = Readonly<{
  chainId: number;
  rpc?: string;
  contracts: Record<string, string>;
  evmContracts: Record<string, Readonly<{
    address?: string;
    transactionHash: string;
  }>>;
}>;

const argument = (name: string): string | undefined => {
  const prefix = `${name}=`;
  return process.argv.slice(2).find((value) => value.startsWith(prefix))?.slice(prefix.length);
};

const deploymentPath = resolve(
  process.cwd(),
  argument('--deployment') || 'jurisdictions/deployments/ethereum-sepolia.json',
);
const buildInfoDirectory = resolve(process.cwd(), 'jurisdictions/artifacts/build-info');
const deployment = JSON.parse(readFileSync(deploymentPath, 'utf8')) as DeploymentEvidence;
if (!Number.isSafeInteger(deployment.chainId) || deployment.chainId <= 0) {
  throw new Error(`VERIFY_CHAIN_ID_INVALID:${String(deployment.chainId)}`);
}
const rpcUrl = argument('--rpc') || deployment.rpc;
if (!rpcUrl) throw new Error('VERIFY_RPC_URL_MISSING');
if (process.argv.includes('--bytecode-only')) {
  console.log(safeStringify(await verifyEvmDeploymentBytecode(deployment, rpcUrl, Number(argument('--confirmations')))));
  process.exit(0);
}

const entityRegistryAddress = deployment.evmContracts['entityRegistry']?.address
  || deployment.contracts['entityRegistry'];
if (!entityRegistryAddress) throw new Error('VERIFY_ENTITY_REGISTRY_ADDRESS_MISSING');
await verifyEntityRegistryGovernanceDomains(rpcUrl, entityRegistryAddress);

// Hardhat stores compiler input and output separately. Resolve the exact
// input selected by each artifact, including linked libraries.
const targets = {
  ...STACK_ARTIFACTS,
  ...(deployment.evmContracts['stablecoin'] ? {
    stablecoin: { path: 'solidity/ERC20Mock.sol/ERC20Mock.json', contractName: 'ERC20Mock' },
  } : {}),
};
const buildInfoFor = ({ path, contractName }: { path: string; contractName: string }) => {
  const artifact = JSON.parse(readFileSync(resolve(buildInfoDirectory, '..', path), 'utf8'));
  const identifier = `${artifact.inputSourceName}:${contractName}`;
  const info = JSON.parse(readFileSync(resolve(buildInfoDirectory, `${artifact.buildInfoId}.json`), 'utf8')) as BuildInfo;
  if (artifact.contractName !== contractName || info.id !== artifact.buildInfoId ||
      !info.solcLongVersion.startsWith('0.8.37+commit.') || !Object.hasOwn(info.input.sources, artifact.inputSourceName)) {
    throw new Error(`VERIFY_BUILD_INFO_MISMATCH:${identifier}`);
  }
  return { identifier, info };
};

const postVerification = async (
  address: string,
  identifier: string,
  transactionHash: string,
  buildInfo: BuildInfo,
): Promise<Record<string, unknown>> => {
  const response = await fetch(
    `https://sourcify.dev/server/v2/verify/${deployment.chainId}/${address}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({
        stdJsonInput: buildInfo.input,
        compilerVersion: buildInfo.solcLongVersion,
        contractIdentifier: identifier,
        creationTransactionHash: transactionHash,
      }),
    },
  );
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`VERIFY_SUBMIT_FAILED:${identifier}:${response.status}:${safeStringify(body)}`);
  }
  return body;
};

const waitForVerification = async (
  verificationId: string,
  identifier: string,
): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const response = await fetch(`https://sourcify.dev/server/v2/verify/${verificationId}`);
    const body = await response.json() as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(`VERIFY_STATUS_FAILED:${identifier}:${response.status}:${safeStringify(body)}`);
    }
    if (body['isJobCompleted'] === true) {
      const contract = body['contract'] as { match?: unknown } | undefined;
      if (contract?.match === 'exact_match') return body;
      throw new Error(`VERIFY_JOB_INEXACT:${identifier}:${safeStringify(body)}`);
    }
    const status = String(body['status'] || body['jobStatus'] || '').toLowerCase();
    if (/success|verified|complete/.test(status)) return body;
    if (/fail|error/.test(status)) {
      throw new Error(`VERIFY_JOB_FAILED:${identifier}:${safeStringify(body)}`);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
  }
  throw new Error(`VERIFY_JOB_TIMEOUT:${identifier}:${verificationId}`);
};

const readExistingVerification = async (
  address: string,
): Promise<Record<string, unknown> | null> => {
  const response = await fetch(
    `https://sourcify.dev/server/v2/contract/${deployment.chainId}/${address}`,
  );
  if (response.status === 404) return null;
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`VERIFY_LOOKUP_FAILED:${address}:${response.status}:${safeStringify(body)}`);
  }
  return body['match'] === 'exact_match' ? body : null;
};

const results: Array<Record<string, unknown>> = [];
const builds = Object.entries(targets).map(([key, target]) => ({ key, ...buildInfoFor(target) }));
for (const { key: deploymentKey, identifier, info } of builds) {
  const contract = deployment.evmContracts[deploymentKey];
  const address = contract?.address || deployment.contracts[deploymentKey];
  if (!contract?.transactionHash || !address) {
    throw new Error(`VERIFY_DEPLOYMENT_EVIDENCE_MISSING:${deploymentKey}`);
  }
  const existing = await readExistingVerification(address);
  const submitted = existing ?? await postVerification(address, identifier, contract.transactionHash, info);
  const verificationId = String(submitted['verificationId'] || '');
  const completed = existing ?? (
    verificationId ? await waitForVerification(verificationId, identifier) : submitted
  );
  results.push({
    deploymentKey,
    identifier,
    address,
    verificationId: verificationId || null,
    result: completed,
  });
}

console.log(safeStringify({
  kind: 'PUBLIC_SOURCE_VERIFICATION',
  chainId: deployment.chainId,
  compiler: builds[0]?.info.solcLongVersion,
  contracts: results,
}));
