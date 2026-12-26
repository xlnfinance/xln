#!/usr/bin/env bun

import { STACK_ARTIFACTS, checkRuntimeSize } from '../../../jurisdiction/adapter/stack-manager/artifacts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

type AstNode = {
  nodeType?: string;
  name?: string;
  nodes?: unknown[];
  parameters?: AstNode;
  body?: unknown;
  expression?: AstNode;
  memberName?: string;
  typeName?: AstNode;
  arguments?: unknown[];
  kind?: string;
  visibility?: string;
  stateMutability?: string;
  members?: unknown[];
  [key: string]: unknown;
};
type BuildInfo = {
  input: { sources: Record<string, { content: string }> };
  output: { sources: Record<string, { ast: AstNode }> };
};
type SourceName = typeof SOURCE_NAMES[number];
type BuildMap = Record<SourceName, BuildInfo>;

const CONTRACT_ROOT = 'jurisdictions/solidity';
const SOURCE_NAMES = ['Court', 'Depository', 'DepositoryOps', 'EntityRegistry', 'EntityRegistryOps', 'HankoVerifier', 'HankoCodec', 'HankoEncoding'] as const;

const fail = (message: string): never => {
  throw new Error(`ONCHAIN_HANKO_AST_VIOLATION: ${message}`);
};

const walk = (value: unknown, visit: (node: AstNode) => void): void => {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const node = value as AstNode;
  if (typeof node.nodeType === 'string') visit(node);
  for (const child of Object.values(node)) walk(child, visit);
};

const artifactPath = (name: string): string =>
  `jurisdictions/artifacts/solidity/${name}.sol/${name}.json`;

// Hardhat 3 layout: the artifact carries `buildInfoId`; the build-info split is
// `build-info/<id>.json` (compiler input) and `build-info/<id>.output.json`
// (compiler output). Local sources are keyed `project/solidity/<name>.sol`.
const BUILD_INFO_DIR = 'jurisdictions/artifacts/build-info';

const readBuildInfo = (name: SourceName): BuildInfo => {
  const artifact = JSON.parse(readFileSync(artifactPath(name), 'utf8')) as { buildInfoId?: string };
  if (!artifact.buildInfoId) fail(`artifact ${name} has no buildInfoId`);
  const inputPath = resolve(join(BUILD_INFO_DIR, `${artifact.buildInfoId}.json`));
  const outputPath = resolve(join(dirname(inputPath), `${artifact.buildInfoId}.output.json`));
  const input = JSON.parse(readFileSync(inputPath, 'utf8')) as { input: BuildInfo['input'] };
  const output = JSON.parse(readFileSync(outputPath, 'utf8')) as { output: BuildInfo['output'] };
  return { input: input.input, output: output.output };
};

const sourceKey = (sources: Record<string, unknown>, name: SourceName): string => {
  for (const key of [`project/solidity/${name}.sol`, `solidity/${name}.sol`]) {
    if (key in sources) return key;
  }
  return `project/solidity/${name}.sol`;
};

const isFresh = (build: BuildInfo, name: SourceName): boolean => {
  const key = sourceKey(build.input.sources, name);
  return build.input.sources[key]?.content === readFileSync(`${CONTRACT_ROOT}/${name}.sol`, 'utf8');
};

const readBuildMap = (): BuildMap => Object.fromEntries(
  SOURCE_NAMES.map((name) => [name, readBuildInfo(name)]),
) as BuildMap;

const loadFreshBuildInfo = (): BuildMap => {
  try {
    const builds = readBuildMap();
    if (SOURCE_NAMES.every((name) => isFresh(builds[name], name))) return builds;
  } catch {
    // Missing or unreadable build-info is repaired by the canonical compiler below.
  }
  const compiled = spawnSync('bun', ['run', 'compile'], {
    cwd: 'jurisdictions',
    encoding: 'utf8',
  });
  if (compiled.stdout) process.stdout.write(compiled.stdout);
  if (compiled.stderr) process.stderr.write(compiled.stderr);
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) fail(`Hardhat compile failed with exit ${String(compiled.status)}`);
  const builds = readBuildMap();
  if (!SOURCE_NAMES.every((name) => isFresh(builds[name], name))) {
    fail('Hardhat build-info does not match current Hanko sources');
  }
  return builds;
};

const findContract = (build: BuildInfo, name: string): AstNode => {
  const source = build.output.sources[sourceKey(build.output.sources, name as SourceName)]?.ast;
  if (!source) fail(`missing AST for ${name}`);
  let result: AstNode | undefined;
  walk(source, (node) => {
    if (node.nodeType === 'ContractDefinition' && node.name === name) result = node;
  });
  if (!result) fail(`missing ContractDefinition ${name}`);
  return result as AstNode;
};

const functions = (contract: AstNode): AstNode[] => {
  const nodes = contract.nodes;
  if (!Array.isArray(nodes)) fail(`malformed contract AST ${String(contract.name)}`);
  return (nodes as unknown[]).filter((node): node is AstNode =>
    Boolean(node && typeof node === 'object' && (node as AstNode).nodeType === 'FunctionDefinition'));
};

const namedFunction = (contract: AstNode, name: string): AstNode => {
  const matches = functions(contract).filter((fn) => fn.name === name);
  if (matches.length !== 1) fail(`${String(contract.name)}.${name} count=${matches.length}`);
  return matches[0]!;
};

const parameterNames = (fn: AstNode): string[] => {
  const parameters = (fn.parameters as AstNode | undefined)?.parameters;
  if (!Array.isArray(parameters)) return [];
  return parameters.map((parameter) => String((parameter as AstNode).name ?? ''));
};

const calledNames = (fn: AstNode): string[] => {
  const names: string[] = [];
  walk(fn.body, (node) => {
    if (node.nodeType !== 'FunctionCall') return;
    const expression = node.expression as AstNode | undefined;
    if (expression?.nodeType === 'Identifier') names.push(String(expression.name));
    if (expression?.nodeType === 'MemberAccess') names.push(String(expression.memberName));
  });
  return names;
};

const hankoEncodingCalls = (fn: AstNode): string[] => {
  const names: string[] = [];
  walk(fn.body, (node) => {
    if (node.nodeType !== 'MemberAccess') return;
    const expression = node.expression as AstNode | undefined;
    if (expression?.nodeType === 'Identifier' && expression.name === 'HankoEncoding') {
      names.push(String(node.memberName));
    }
  });
  return names;
};

const hasChainId = (fn: AstNode): boolean => {
  let found = false;
  walk(fn.body, (node) => {
    const expression = node.expression as AstNode | undefined;
    if (node.nodeType === 'MemberAccess' && node.memberName === 'chainid' && expression?.name === 'block') {
      found = true;
    }
  });
  return found;
};

const hasAddressThis = (fn: AstNode): boolean => {
  let found = false;
  walk(fn.body, (node) => {
    if (node.nodeType !== 'FunctionCall') return;
    const expression = node.expression as AstNode | undefined;
    const typeName = expression?.typeName as AstNode | undefined;
    const args = node.arguments;
    if (
      expression?.nodeType === 'ElementaryTypeNameExpression' &&
      typeName?.name === 'address' &&
      Array.isArray(args) &&
      (args[0] as AstNode | undefined)?.name === 'this'
    ) found = true;
  });
  return found;
};

const assertExact = (actual: string[], expected: string[], label: string): void => {
  const normalizedActual = [...actual].sort();
  const normalizedExpected = [...expected].sort();
  if (JSON.stringify(normalizedActual) !== JSON.stringify(normalizedExpected)) {
    fail(`${label}: actual=${normalizedActual.join(',') || '-'} expected=${normalizedExpected.join(',') || '-'}`);
  }
};

const recursiveTsFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory()
    ? recursiveTsFiles(join(directory, entry.name))
    : entry.name.endsWith('.ts') ? [join(directory, entry.name)] : []);

const recursiveFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory()
    ? recursiveFiles(join(directory, entry.name))
    : [join(directory, entry.name)]);

export const checkOnchainHankoAst = (): void => {
  const builds = loadFreshBuildInfo();
  const contracts = Object.fromEntries(
    SOURCE_NAMES.map((name) => [name, findContract(builds[name], name)]),
  ) as Record<SourceName, AstNode>;

  const sizes = Object.values(STACK_ARTIFACTS).map(({ contractName: name }) => {
    const artifact = JSON.parse(readFileSync(artifactPath(name), 'utf8'));
    return `${name}=${checkRuntimeSize(name, artifact.deployedBytecode)}`;
  });

  const codecFunctions = functions(contracts.HankoCodec).filter((fn) => fn.kind === 'function');
  const codecNames = [
    'encodeBatchHankoPayloadForDomain', 'computeBatchHankoHashForDomain',
    'encodeCooperativeUpdateHankoPayloadForDomain', 'computeCooperativeUpdateHankoHashForDomain',
    'encodeDisputeProofHankoPayloadForDomain', 'computeDisputeProofHankoHashForDomain',
    'encodeFinalDisputeProofHankoPayloadForDomain', 'computeFinalDisputeProofHankoHashForDomain',
    'encodeCooperativeDisputeProofHankoPayloadForDomain', 'computeCooperativeDisputeProofHankoHashForDomain',
    'encodeWatchtowerCounterDisputeHankoPayloadForDomain', 'computeWatchtowerCounterDisputeHankoHashForDomain',
    'encodeEntityTransferHankoPayloadForDomain', 'computeEntityTransferHankoHashForDomain',
    'encodeReleaseControlSharesHankoPayloadForDomain', 'computeReleaseControlSharesHankoHashForDomain',
    'encodeCancelEntityRegistryActionHankoPayloadForDomain', 'computeCancelEntityRegistryActionHankoHashForDomain',
    'encodeBoardProposalHankoPayloadForDomain', 'computeBoardProposalHankoHashForDomain',
    'encodeBoardProposalCancelHankoPayloadForDomain', 'computeBoardProposalCancelHankoHashForDomain',
  ];
  assertExact(codecFunctions.map((fn) => String(fn.name)), codecNames, 'HankoCodec surface');
  for (const fn of codecFunctions) {
    if (fn.visibility !== 'external' || fn.stateMutability !== 'pure') {
      fail(`HankoCodec.${String(fn.name)} must remain external pure`);
    }
    if (hankoEncodingCalls(fn).length !== 1) fail(`HankoCodec.${String(fn.name)} must call HankoEncoding exactly once`);
  }

  const localEncoders: Record<string, string> = {
    _encodeCooperativeUpdateHankoPayload: 'encodeCooperativeUpdate',
    _encodeDisputeProofHankoPayload: 'encodeDisputeProof',
  };
  for (const [name, encodingCall] of Object.entries(localEncoders)) {
    const fn = namedFunction(contracts.Court, name);
    if (fn.visibility !== 'private' || fn.stateMutability !== 'view') fail(`Account.${name} must remain private view`);
    if (!hasChainId(fn) || !hasAddressThis(fn)) fail(`Account.${name} must derive block.chainid + address(this)`);
    assertExact(hankoEncodingCalls(fn), [encodingCall], `Account.${name} encoding calls`);
  }

  // The linked Account library verifies the tower authorization at the same
  // storage/mutation boundary where it locks the counter-proof. It still uses
  // the one canonical HankoEncoding formula and derives the delegatecall
  // chain/address domain locally; this is not a second financial formula.
  const towerRegistration = namedFunction(contracts.Court, 'registerWatchtowerCounterDispute');
  if (!hasChainId(towerRegistration) || !hasAddressThis(towerRegistration)) {
    fail('Account.registerWatchtowerCounterDispute must derive local domain');
  }
  assertExact(
    hankoEncodingCalls(towerRegistration),
    ['encodeWatchtowerCounterDispute'],
    'Account.registerWatchtowerCounterDispute encoding calls',
  );

  for (const [contractName, functionName, encodingName] of [
    ['DepositoryOps', 'computeBatchHankoHash', 'encodeBatch'],
    ['Depository', 'computeWatchtowerCounterDisputeHash', 'encodeWatchtowerCounterDispute'],
    ['EntityRegistryOps', 'computeBoardProposalHash', 'encodeBoardProposal'],
    ['EntityRegistryOps', 'computeBoardProposalCancelHash', 'encodeBoardProposalCancel'],
    ['EntityRegistryOps', 'computeEntityTransferHankoHash', 'encodeEntityTransfer'],
    ['EntityRegistryOps', 'computeReleaseControlSharesHankoHash', 'encodeReleaseControlShares'],
    ['EntityRegistryOps', 'computeWatchtowerMinSequenceHankoHash', 'encodeWatchtowerMinSequence'],
    ['EntityRegistryOps', 'computeWatchtowerPairMinSequenceHankoHash', 'encodeWatchtowerPairMinSequence'],
    ['EntityRegistryOps', 'computeCancelEntityRegistryActionHankoHash', 'encodeCancelEntityRegistryAction'],
  ] as const) {
    const fn = namedFunction(contracts[contractName], functionName);
    if (!hasChainId(fn) || !hasAddressThis(fn)) fail(`${contractName}.${functionName} must derive local domain`);
    assertExact(hankoEncodingCalls(fn), [encodingName], `${contractName}.${functionName} encoding calls`);
  }

  const productionInventory = (['Court', 'Depository', 'DepositoryOps', 'EntityRegistry', 'EntityRegistryOps'] as const).flatMap((contractName) =>
    functions(contracts[contractName]!).flatMap((fn) => hankoEncodingCalls(fn).map((call) =>
      `${contractName}.${String(fn.name)}:${call}`)));
  assertExact(productionInventory, [
    'DepositoryOps.computeBatchHankoHash:encodeBatch',
    'Court._encodeCooperativeUpdateHankoPayload:encodeCooperativeUpdate',
    'Court._encodeDisputeProofHankoPayload:encodeDisputeProof',
    'Court.registerWatchtowerCounterDispute:encodeWatchtowerCounterDispute',
    'Depository.computeWatchtowerCounterDisputeHash:encodeWatchtowerCounterDispute',
    'EntityRegistryOps.computeEntityTransferHankoHash:encodeEntityTransfer',
    'EntityRegistryOps.computeReleaseControlSharesHankoHash:encodeReleaseControlShares',
    'EntityRegistryOps.computeCancelEntityRegistryActionHankoHash:encodeCancelEntityRegistryAction',
    'EntityRegistryOps.computeWatchtowerMinSequenceHankoHash:encodeWatchtowerMinSequence',
    'EntityRegistryOps.computeWatchtowerPairMinSequenceHankoHash:encodeWatchtowerPairMinSequence',
    'EntityRegistryOps.computeBoardProposalHash:encodeBoardProposal',
    'EntityRegistryOps.computeBoardProposalCancelHash:encodeBoardProposalCancel',
    'EntityRegistryOps.prepareCancelBoardProposal:encodeBoardProposalCancel',
    'EntityRegistryOps.prepareBoardProposal:encodeBoardProposal',
  ], 'production HankoEncoding inventory');

  for (const [contractName, functionNames] of [
    ['Court', Object.keys(localEncoders)],
    ['DepositoryOps', ['computeBatchHankoHash']],
    ['Depository', ['processBatch', 'computeWatchtowerCounterDisputeHash', 'watchtowerCounterDispute']],
    ['EntityRegistry', ['entityTransferTokens', 'releaseControlShares', 'setWatchtowerPairMinSequence', 'cancelEntityRegistryAction']],
  ] as const) {
    for (const functionName of functionNames) {
      const names = parameterNames(namedFunction(contracts[contractName], functionName));
      const forbidden = names
        .filter((name) => name === 'chainId' || name === 'contractAddress');
      if (forbidden.length) fail(`${contractName}.${functionName} accepts caller-controlled domain`);
      if (contractName === 'EntityRegistry') {
        if (!names.includes('hankoData') || names.includes('encodedBoard') || names.includes('encodedSignature')) {
          fail(`EntityRegistry.${functionName} must accept one canonical Hanko envelope`);
        }
      }
    }
  }
  const pairHashParams = parameterNames(namedFunction(contracts.EntityRegistry, 'computeWatchtowerPairMinSequenceHankoHash'));
  if (pairHashParams.some((name) => name === 'chainId' || name === 'contractAddress')) {
    fail('EntityRegistry.computeWatchtowerPairMinSequenceHankoHash accepts caller-controlled domain');
  }

  if (functions(contracts.EntityRegistry).some((fn) => fn.name === 'recoverEntity')) {
    fail('legacy EntityRegistry.recoverEntity surface was reintroduced');
  }
  for (const [consumer, hashCall] of [
    ['entityTransferTokens', 'computeEntityTransferHankoHash'],
    ['releaseControlShares', 'computeReleaseControlSharesHankoHash'],
    ['cancelEntityRegistryAction', 'computeCancelEntityRegistryActionHankoHash'],
  ]) {
    const calls = calledNames(namedFunction(contracts.EntityRegistry, consumer!));
    if (!calls.includes(hashCall!) || !calls.includes('_requireCurrentEntityHanko')) {
      fail(`${consumer} hash/canonical-Hanko wiring drift`);
    }
  }
  for (const [consumer, hashCall] of [
    ['_proposeBoard', 'prepareBoardProposal'],
    ['_cancelBoardProposal', 'prepareCancelBoardProposal'],
  ]) {
    const fn = namedFunction(contracts.EntityRegistry, consumer!);
    const calls = calledNames(fn);
    if (!calls.includes(hashCall!) || !calls.includes('_requireBoardAuthority')) {
      fail(`${consumer} hash/authority wiring drift`);
    }
    const forbidden = parameterNames(fn)
      .filter((name) => name === 'chainId' || name === 'contractAddress');
    if (forbidden.length) fail(`EntityRegistry.${consumer} accepts caller-controlled domain`);
  }
  for (const opsEncoder of ['prepareBoardProposal', 'prepareCancelBoardProposal'] as const) {
    const fn = namedFunction(contracts.EntityRegistryOps, opsEncoder);
    if (!hasChainId(fn) || !hasAddressThis(fn)) {
      fail(`EntityRegistryOps.${opsEncoder} must derive local domain`);
    }
  }

  const libraryVerifyConsumers = functions(contracts.EntityRegistry)
    .filter((fn) => calledNames(fn).includes('verify'))
    .map((fn) => String(fn.name));
  assertExact(libraryVerifyConsumers, [
    'verifyHankoSignature', '_verifyCurrentHankoSignature',
  ], 'EntityRegistry linked Hanko verifier consumers');

  const counterVerifyConsumers = functions(contracts.EntityRegistry)
    .filter((fn) => calledNames(fn).includes('verifyCounterDispute'))
    .map((fn) => String(fn.name));
  assertExact(counterVerifyConsumers, [
    'verifyCounterDisputeHanko',
  ], 'EntityRegistry counter-dispute Hanko verifier consumers');

  const currentVerifyConsumers = functions(contracts.EntityRegistry)
    .filter((fn) => calledNames(fn).includes('_verifyCurrentHankoSignature'))
    .map((fn) => String(fn.name));
  assertExact(currentVerifyConsumers, [
    'verifyCurrentHankoSignature',
    '_requireBoardAuthority',
    // CONTROL lane: each shareholder Entity proves its vote with a current-board
    // Hanko over the proposal digest (reserve-weighted in Depository).
    '_requireReserveControlMajority',
    '_verifyHubAttestations',
    // DIVIDEND lane: a numbered entity votes its treasury's dividend shares
    // with a current-board Hanko (EOAs use a raw 65-byte signature).
    '_requireDividendShareMajority',
    '_authorizeFoundation',
    '_requireCurrentEntityHanko',
  ], 'EntityRegistry current-only Hanko verifier consumers');

  const entityAuthorizations = functions(contracts.EntityRegistry)
    .filter((fn) => calledNames(fn).includes('_requireCurrentEntityHanko'))
    .map((fn) => String(fn.name));
  assertExact(entityAuthorizations, [
    'entityTransferTokens', 'cancelEntityRegistryAction', 'releaseControlShares',
    // Watchtower appointment fence is a current-board entity action.
    'setWatchtowerMinSequence',
    'setWatchtowerPairMinSequence',
  ], 'EntityRegistry authorized entity actions');

  const verifyConsumers = (['Court', 'Depository', 'EntityRegistry'] as const).flatMap((contractName) =>
    functions(contracts[contractName]!).filter((fn) => calledNames(fn).includes('verifyHankoSignature'))
      .map((fn) => `${contractName}.${String(fn.name)}`));
  assertExact(verifyConsumers, [
    'Court._verifyDisputeProofHanko',
    'Court._disputeStart',
  ], 'verifyHankoSignature consumers');

  const courtCounterVerifyConsumers = (['Court', 'Depository', 'EntityRegistry'] as const).flatMap((contractName) =>
    functions(contracts[contractName]!).filter((fn) => calledNames(fn).includes('verifyCounterDisputeHanko'))
      .map((fn) => `${contractName}.${String(fn.name)}`));
  assertExact(courtCounterVerifyConsumers, [
    'Court._verifyDisputeProofHanko',
  ], 'verifyCounterDisputeHanko consumers');

  const currentInterfaceVerifyConsumers = (['Court', 'Depository', 'DepositoryOps', 'EntityRegistry'] as const).flatMap((contractName) =>
    functions(contracts[contractName]!).filter((fn) => calledNames(fn).includes('verifyCurrentHankoSignature'))
      .map((fn) => `${contractName}.${String(fn.name)}`));
  assertExact(currentInterfaceVerifyConsumers, [
    'Court.processC2R', 'Court._settleDiffs', 'Court.registerWatchtowerCounterDispute',
    'Depository.processBatch',
  ], 'verifyCurrentHankoSignature consumers');

  const finalProofConsumers = (['Court', 'Depository', 'EntityRegistry'] as const).flatMap((contractName) =>
    functions(contracts[contractName]!).filter((fn) => calledNames(fn).includes('verifyFinalDisputeProofHanko'))
      .map((fn) => `${contractName}.${String(fn.name)}`));
  assertExact(finalProofConsumers, [], 'protocol-dead FinalDisputeProof callers');
  if (functions(contracts.Court).some((fn) => fn.name === 'verifyFinalDisputeProofHanko')) {
    fail('protocol-dead Account.verifyFinalDisputeProofHanko surface was reintroduced');
  }
  const typesSources = builds.HankoEncoding.output.sources;
  const typesAst = (typesSources['project/solidity/Types.sol'] ?? typesSources['solidity/Types.sol'])?.ast;
  if (!typesAst) fail('missing Types.sol AST');
  let messageTypeMembers: string[] | undefined;
  walk(typesAst, (node) => {
    if (node.nodeType !== 'EnumDefinition' || node.name !== 'MessageType') return;
    const members = node.members;
    if (!Array.isArray(members)) fail('malformed MessageType enum AST');
    messageTypeMembers = (members as unknown[]).map((member) => String((member as AstNode).name));
  });
  if (messageTypeMembers?.[2] !== 'FinalDisputeProof') {
    fail(`MessageType slot 2 must remain reserved for FinalDisputeProof: ${messageTypeMembers?.join(',') ?? 'missing'}`);
  }

  for (const contractName of ['Court', 'Depository', 'EntityRegistry', 'HankoVerifier', 'HankoEncoding'] as const) {
    let referencesCodec = false;
    walk(contracts[contractName]!, (node) => {
      if (node.name === 'HankoCodec') referencesCodec = true;
    });
    if (referencesCodec) fail(`${contractName} production AST references HankoCodec`);
  }
  const deploymentReferences = [
    'jurisdictions/ignition',
    'jurisdictions/scripts',
    'core/jurisdiction/adapter',
    'core/node/orchestrator',
    'scripts',
    'frontend/src',
  ].filter((directory) => existsSync(directory)).flatMap(recursiveFiles).filter((path) => (
    !path.startsWith('jurisdictions/ignition/deployments/') &&
    !path.startsWith('scripts/debug/') &&
    readFileSync(path, 'utf8').includes('HankoCodec')
  ));
  assertExact(deploymentReferences, [], 'production stack HankoCodec references');

  const labels = [
    ['ENTITY', 'TRANSFER'].join('_'),
    ['RELEASE', 'CONTROL', 'SHARES'].join('_'),
  ];
  const tsFiles = recursiveTsFiles('core');
  for (const label of labels) {
    const producers = tsFiles.filter((path) => readFileSync(path, 'utf8').includes(`'${label}'`));
    assertExact(producers, ['core/hanko/onchain-domain.ts'], `runtime ${label} literal producers`);
  }

  console.log(`on-chain Hanko AST check passed (${sizes.join(', ')}, FinalDisputeProof callers=0)`);
};

if (import.meta.main) checkOnchainHankoAst();
