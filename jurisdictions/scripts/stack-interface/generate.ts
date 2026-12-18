#!/usr/bin/env bun
/**
 * Generates frontend/src/lib/stack/stack-interface.json: the interface of every deployed
 * unit of the xln contract stack, its measured gas and the fitted batch gas model.
 *
 *   bun jurisdictions/scripts/stack-interface/generate.ts            regenerate and write
 *
 * The file has two parts. Everything outside `measured` is derived from the compiled
 * artifacts and must be byte-identical on every machine. `measured` comes from forge and
 * anvil runs and records a hash of its inputs; check-stack-interface-drift.ts rebuilds the
 * first part and compares that hash, so neither part can go stale silently.
 *
 * Source links point at `sourceCommit`, the last commit that touched the stack's Solidity
 * sources. A commit cannot name itself, so Solidity edits are committed first and this
 * file is regenerated in the following commit.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EIP170_BYTES, STACK_ARTIFACTS } from '../../../core/jurisdiction/adapter/stack-manager/artifacts';
import { declarationsOf, describeUnit, importClosure, limitsOf, repoPath, type CompilerSources, type MethodIdentifiers } from './ast';
import { chainGasCaps } from './chains';
import { fitGasModel, parseGasPoints } from './fit';
import {
  FUZZ_SEED, SELF_ACCOUNTING_SUITES, deploymentReceiptGas, gasReport, isolatedBudgetFailures,
  measurementInputsSha256, modelLogLines, toolVersion, type FunctionGas,
} from './measure';
import { PROCESS_BATCH_MODEL } from './model-spec';

const { prepareStackDeployment } = require('../deployment/prepare-court-deployment.cjs') as {
  prepareStackDeployment: (inputs: Record<string, unknown>) => Promise<{
    drafts: { contract: string; method?: string; transaction: Record<string, unknown> }[];
  }>;
};

export const ROOT = join(import.meta.dir, '../../..');
export const OUTPUT_PATH = 'frontend/src/lib/stack/stack-interface.json';
const REPOSITORY = 'xlnfinance/xln';
const ARTIFACTS = join(ROOT, 'jurisdictions/artifacts');
/** Any address works for an unsigned draft; the measured deployment uses anvil's own account. */
const DRAFT_SENDER = '0x000000000000000000000000000000000000dEaD';
const MEASUREMENT_INPUTS = [
  'jurisdictions/solidity',
  'jurisdictions/test/foundry',
  'jurisdictions/foundry.toml',
  'jurisdictions/scripts/setup-forge-std.sh',
  'jurisdictions/scripts/stack-interface',
  'jurisdictions/scripts/deployment/prepare-court-deployment.cjs',
  'jurisdictions/scripts/foundation-hanko.cjs',
  'core/jurisdiction/adapter/stack-manager/artifacts.ts',
  'node_modules/@openzeppelin/contracts/package.json',
] as const;

type Artifact = {
  contractName: string; sourceName: string; deployedBytecode: string; buildInfoId: string;
  linkReferences: Record<string, Record<string, unknown>>;
};
type BuildInfo = {
  solcVersion: string;
  settings: { evmVersion: string; viaIR: boolean; optimizer: { enabled: boolean; runs: number } };
  inputSources: Record<string, { content: string }>;
  sources: CompilerSources;
  contracts: Record<string, Record<string, { evm: { methodIdentifiers: MethodIdentifiers } }>>;
};

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

const git = (args: string[]): string => {
  const result = Bun.spawnSync(['git', ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`STACK_INTERFACE_GIT_FAILED:${args.join(' ')}:${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

const stackDrafts = async (inputs: { chainId: number; from: string }) =>
  (await prepareStackDeployment({
    ...inputs, nonce: 0, foundation: inputs.from, tokens: [{ symbol: 'USDT', decimals: 6, deployTestToken: true }],
  })).drafts;

const readArtifact = (id: string): Artifact => {
  const [sourceName, contractName] = id.split(':');
  const path = join(ARTIFACTS, sourceName!, `${contractName}.json`);
  if (!existsSync(path)) throw new Error(`STACK_INTERFACE_ARTIFACT_MISSING:${id}: run \`bun run contracts:sync\``);
  return readJson<Artifact>(path);
};

const readBuildInfo = (id: string): BuildInfo => {
  const input = readJson<{ solcVersion: string; input: { settings: BuildInfo['settings']; sources: BuildInfo['inputSources'] } }>(
    join(ARTIFACTS, 'build-info', `${id}.json`));
  const output = readJson<{ output: Pick<BuildInfo, 'sources' | 'contracts'> }>(join(ARTIFACTS, 'build-info', `${id}.output.json`));
  return {
    solcVersion: input.solcVersion, settings: input.input.settings, inputSources: input.input.sources,
    sources: output.output.sources, contracts: output.output.contracts,
  };
};

const bytecodeBytes = (code: string): number => {
  // A link placeholder occupies the 20 bytes of the address that replaces it.
  if (!/^0x(?:[0-9a-f]{2}|__\$[0-9a-f]{34}\$__)*$/i.test(code)) throw new Error('STACK_INTERFACE_BYTECODE_INVALID');
  return (code.length - 2) / 2;
};

/** Everything derived from compiled artifacts and the working tree: no chain, no forge. */
export const buildStatic = async () => {
  const deployed = (await stackDrafts({ chainId: 31337, from: DRAFT_SENDER })).filter(draft => !draft.method).map(draft => draft.contract);
  const stackIds = new Set<string>(Object.values(STACK_ARTIFACTS).map(entry => `${entry.sourceName}:${entry.contractName}`));
  const undeployed = [...stackIds].filter(id => !deployed.includes(id));
  if (undeployed.length) throw new Error(`STACK_INTERFACE_UNIT_NOT_DEPLOYED:${undeployed.join(',')}`);
  const artifacts = deployed.map(readArtifact);
  const buildIds = new Set(artifacts.map(artifact => artifact.buildInfoId));
  if (buildIds.size !== 1) throw new Error(`STACK_INTERFACE_BUILD_INFO_SPLIT:${[...buildIds].join(',')}`);
  const build = readBuildInfo(artifacts[0]!.buildInfoId);
  const compilerSource = (sourceName: string): string => `project/${sourceName}`;
  const sourceBytes = (source: string): Buffer => {
    const path = join(ROOT, repoPath(source));
    if (!source.startsWith('project/') || !existsSync(path)) throw new Error(`STACK_INTERFACE_SOURCE_UNAVAILABLE:${source}`);
    const bytes = readFileSync(path);
    if (build.inputSources[source]?.content !== bytes.toString('utf8')) {
      throw new Error(`STACK_INTERFACE_ARTIFACTS_STALE:${source}: run \`bun run contracts:sync\``);
    }
    return bytes;
  };
  const closure = importClosure(build.sources, artifacts.map(artifact => compilerSource(artifact.sourceName)));
  const projectSources = closure.filter(source => source.startsWith('project/'));
  const sourcePaths = projectSources.map(repoPath);
  if (git(['status', '--porcelain', '--', ...sourcePaths])) {
    throw new Error('STACK_INTERFACE_SOURCES_UNCOMMITTED: commit the Solidity sources, then regenerate in the next commit');
  }
  const sourceCommit = git(['log', '-1', '--format=%H', '--', ...sourcePaths]);
  const blobUrl = (path: string): string => `https://github.com/${REPOSITORY}/blob/${sourceCommit}/${path}`;
  const limits = limitsOf(build.sources, projectSources);
  const missingLimit = PROCESS_BATCH_MODEL.constraints.map(constraint => constraint.limit).find(name => limits[name] === undefined);
  if (missingLimit) throw new Error(`STACK_INTERFACE_LIMIT_MISSING:${missingLimit}`);

  const units = artifacts.map((artifact, deployOrder) => {
    const source = compilerSource(artifact.sourceName);
    const compiled = build.contracts[source]?.[artifact.contractName];
    if (!compiled) throw new Error(`STACK_INTERFACE_COMPILED_UNIT_MISSING:${artifact.contractName}`);
    const bytes = bytecodeBytes(artifact.deployedBytecode);
    return {
      name: artifact.contractName,
      role: stackIds.has(`${artifact.sourceName}:${artifact.contractName}`) ? 'stack' : 'test-token',
      deployOrder,
      ...describeUnit(build.sources, source, artifact.contractName, compiled.evm.methodIdentifiers, sourceBytes),
      bytecodeBytes: bytes,
      bytecodeLimitPercent: Math.round((bytes / EIP170_BYTES) * 1000) / 10,
      linkedLibraries: Object.values(artifact.linkReferences).flatMap(Object.keys).sort(),
    };
  });
  return {
    schema: 1,
    repository: REPOSITORY,
    sourceCommit,
    compiler: {
      solc: build.solcVersion, evmVersion: build.settings.evmVersion, viaIR: build.settings.viaIR,
      optimizerRuns: build.settings.optimizer.runs,
    },
    bytecodeLimitBytes: EIP170_BYTES,
    chains: chainGasCaps(blobUrl),
    limits,
    sources: projectSources.map(source => ({
      path: repoPath(source),
      lines: sourceBytes(source).toString('utf8').split('\n').length - 1,
      declarations: declarationsOf(build.sources[source]!.ast),
    })),
    externalSourceCount: closure.length - projectSources.length,
    units,
    model: {
      unit: PROCESS_BATCH_MODEL.unit,
      functionName: PROCESS_BATCH_MODEL.functionName,
      params: PROCESS_BATCH_MODEL.params,
      oneTime: PROCESS_BATCH_MODEL.oneTime,
      constraints: PROCESS_BATCH_MODEL.constraints,
      assumptions: PROCESS_BATCH_MODEL.assumptions,
      notModelled: PROCESS_BATCH_MODEL.notModelled,
    },
  };
};

export type StaticInterface = Awaited<ReturnType<typeof buildStatic>>;

export const measurementInputsHash = (): string => measurementInputsSha256(ROOT, MEASUREMENT_INPUTS);

/** Runs forge and anvil. Takes about a minute on a warm forge cache. */
export const measure = async (staticPart: StaticInterface) => {
  const budgetFailures = isolatedBudgetFailures(ROOT);
  const report = gasReport(ROOT);
  const functionGas: Record<string, FunctionGas> = {};
  // A test may call a selector the unit does not implement (the call reverts); forge still
  // reports it under that unit. Such calls are listed, not attributed to any function.
  const callsToMissingFunctions: string[] = [];
  for (const unit of staticPart.units) {
    const measuredFunctions = report.functions[`${unit.sourcePath.replace(/^jurisdictions\//, '')}:${unit.name}`] ?? {};
    const known = new Set(unit.functions.map(fn => fn.abiSignature));
    callsToMissingFunctions.push(
      ...Object.keys(measuredFunctions).filter(signature => !known.has(signature)).map(signature => `${unit.name}.${signature}`));
    for (const fn of unit.functions) {
      const gas = measuredFunctions[fn.abiSignature];
      if (gas) functionGas[`${unit.name}.${fn.selector}`] = gas;
    }
  }
  const receipts = await deploymentReceiptGas(stackDrafts);
  const deployGas = Object.fromEntries(staticPart.units.map(unit => {
    const id = `${unit.sourcePath.replace(/^jurisdictions\//, '')}:${unit.name}`;
    const gas = receipts[id];
    if (gas === undefined) throw new Error(`STACK_MEASURE_DEPLOYMENT_MISSING:${id}`);
    return [unit.name, gas];
  }));
  // ClauseEvaluator takes no constructor argument and links nothing, so forge deploys the
  // same init code inside a test: its isolated gas must equal the anvil receipt exactly.
  const witness = STACK_ARTIFACTS.clauseEvaluator;
  const witnessId = `${witness.sourceName}:${witness.contractName}`;
  const crossCheck = { unit: witness.contractName, anvilReceiptGas: receipts[witnessId], forgeIsolatedGas: report.deployments[witnessId] };
  if (crossCheck.anvilReceiptGas === undefined || crossCheck.anvilReceiptGas !== crossCheck.forgeIsolatedGas) {
    throw new Error(`STACK_MEASURE_CROSS_CHECK_FAILED:${JSON.stringify(crossCheck)}`);
  }
  const points = parseGasPoints(modelLogLines(ROOT)).get(PROCESS_BATCH_MODEL.logKey);
  if (!points) throw new Error(`STACK_MEASURE_MODEL_POINTS_MISSING:${PROCESS_BATCH_MODEL.logKey}`);
  return {
    inputsSha256: measurementInputsHash(),
    chain: 'local anvil and forge EVM, Osaka hardfork',
    toolchain: { forge: toolVersion('forge'), anvil: toolVersion('anvil') },
    gasReport: {
      command: 'forge test --gas-report',
      fuzzSeed: FUZZ_SEED,
      selfAccountingSuites: SELF_ACCOUNTING_SUITES,
      budgetAssertionFailuresUnderIsolation: budgetFailures,
      callsToMissingFunctions: callsToMissingFunctions.sort(),
    },
    deployCrossCheck: crossCheck,
    deployGas,
    functionGas,
    model: fitGasModel(points, PROCESS_BATCH_MODEL.params.map(param => param.key), PROCESS_BATCH_MODEL.oneTime),
  };
};

export type StackInterface = StaticInterface & { measured: Awaited<ReturnType<typeof measure>> };

export const serialize = (value: unknown): string => `${JSON.stringify(value, null, 1)}\n`;

if (import.meta.main) {
  const staticPart = await buildStatic();
  const document: StackInterface = { ...staticPart, measured: await measure(staticPart) };
  const output = join(ROOT, OUTPUT_PATH);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, serialize(document));
  const functions = staticPart.units.flatMap(unit => unit.functions.map(fn => `${unit.name}.${fn.selector}`));
  const measured = functions.filter(key => document.measured.functionGas[key]).length;
  console.log(`STACK_INTERFACE_WRITTEN:${OUTPUT_PATH} units=${staticPart.units.length} functions=${functions.length} measured=${measured} ` +
    `notMeasured=${functions.length - measured} modelMaxRelativeError=${document.measured.model.maxRelativeError}`);
}
