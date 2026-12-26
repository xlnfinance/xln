import { normalizeJurisdictionImportRequest, normalizeJurisdictionImportAddress, normalizeJurisdictionImportContracts } from './jurisdiction-import-request';
import { ethers } from 'ethers';

import { createJAdapterThroughPort } from './live-jadapters';
import { normalizeJurisdictionTokenRegistry } from '../../jurisdiction/machine/jurisdiction-runtime/token-registry';
import { devCatalogUsdReferenceTokens, verifyUsdReferenceTokens } from '../../jurisdiction/machine/config/usd-reference-rate';
import { resolveJurisdictionUsdReferenceTokens } from '../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { errorMessage } from '../../support/boundary-guards';
import { createStructuredLogger } from '../../support/logger';
import type { JAdapter, JAdapterConfig, JTokenInfo } from '../../jurisdiction/adapter/types';
import type { UsdReferenceToken } from '../../protocol/config/jurisdiction-config';
import { safeStringify } from '../../protocol/serialization';
import type {
  JurisdictionImportFailure,
  JurisdictionImportRequest,
  JurisdictionImportResult,
  PendingJurisdictionImport,
  RuntimeReplica,
  RuntimeTx,
} from '../types';
import type { JReplica } from '../../types/jurisdiction-runtime';
import { requireRuntimeMempool } from '../mempool/input-queue';
import { ensureRuntimeInfrastructure } from '../envelope/replica-envelope';
import { jSubmitDueClockMs } from './j-submit-state';

type ImportJRuntimeTx = Extract<RuntimeTx, { type: 'importJ' }>;
type CompleteImportJRuntimeTx = Extract<RuntimeTx, { type: 'completeImportJ' }>;

const LOCAL_J_IMPORT_RESULT = Symbol.for('xln.runtime.j-import-result.local');
const jurisdictionImportLog = createStructuredLogger('runtime.jurisdiction_import');
const IMPORT_RETRY_BASE_MS = 5_000;
const IMPORT_RETRY_MAX_MS = 300_000;

/** The request or its own endpoint contradicts the import: retrying this intent cannot succeed. */
class JurisdictionImportRejectedError extends Error {
  constructor(readonly code: string, detail: string) {
    super(`${code}:${detail}`);
    this.name = 'JurisdictionImportRejectedError';
  }
}

export const buildJurisdictionImportRequestHash = (
  request: JurisdictionImportRequest,
): string => ethers.keccak256(ethers.toUtf8Bytes(safeStringify({
  domain: 'xln/jurisdiction-import/v1',
  request: normalizeJurisdictionImportRequest(request),
})));

const jurisdictionNameKey = (name: string): string => name.trim().toLowerCase();

const findJurisdictionReplica = (
  env: RuntimeReplica,
  name: string,
): [string, JReplica] | null => {
  const wanted = jurisdictionNameKey(name);
  for (const entry of env.state.jReplicas.entries()) {
    if (jurisdictionNameKey(entry[0]) === wanted) return entry;
  }
  return null;
};

export const assertReplicaMatchesRequest = (
  replica: JReplica,
  request: Pick<JurisdictionImportRequest, 'name' | 'chainId' | 'entityRegistryDeploymentBlock' | 'contracts'>,
): void => {
  if (Number(replica.chainId) !== request.chainId) {
    throw new Error(`IMPORT_J_EXISTING_CHAIN_CONFLICT:${request.name}`);
  }
  if (
    request.entityRegistryDeploymentBlock !== undefined &&
    Number(replica.entityRegistryDeploymentBlock) !== request.entityRegistryDeploymentBlock
  ) {
    throw new Error(`IMPORT_J_EXISTING_DEPLOYMENT_BLOCK_CONFLICT:${request.name}`);
  }
  const requestedContracts = request.contracts;
  if (!requestedContracts) return;
  const existingContracts = normalizeJurisdictionImportContracts(replica.contracts, true);
  const expectedContracts = normalizeJurisdictionImportContracts(requestedContracts, true);
  if (safeStringify(existingContracts) !== safeStringify(expectedContracts)) {
    throw new Error(`IMPORT_J_EXISTING_CONTRACTS_CONFLICT:${request.name}`);
  }
};

export const applyImportJurisdictionIntent = (
  env: RuntimeReplica,
  runtimeTx: ImportJRuntimeTx,
): void => {
  const request = normalizeJurisdictionImportRequest(runtimeTx.data);
  if (request.rpcs.length === 0) {
    const conflictingReplica = [...env.state.jReplicas.entries()].find(([name, replica]) =>
      jurisdictionNameKey(name) !== jurisdictionNameKey(request.name) &&
      Array.isArray(replica.rpcs) && replica.rpcs.length === 0);
    const conflictingIntent = [...(env.infrastructure?.pendingJurisdictionImports?.values() ?? [])]
      .find(intent =>
        jurisdictionNameKey(intent.request.name) !== jurisdictionNameKey(request.name) &&
        intent.request.rpcs.length === 0);
    if (conflictingReplica || conflictingIntent) {
      throw new Error(
        `IMPORT_J_MULTIPLE_BROWSERVM_UNSUPPORTED:${request.name}:` +
        `${conflictingReplica?.[0] ?? conflictingIntent?.request.name ?? 'unknown'}`,
      );
    }
  }
  const existing = findJurisdictionReplica(env, request.name);
  if (existing) {
    if (existing[1].watcherLogQuorum !== (typeof request.rpcPolicy === 'object' ? request.rpcPolicy.min : undefined) ||
        (typeof request.rpcPolicy === 'object' && safeStringify(existing[1].rpcs) !== safeStringify(request.rpcs))) {
      throw new Error(`IMPORT_J_EXISTING_QUORUM_CONFLICT:${request.name}`);
    }
    if (existing[1].watcherReads !== request.watcherReads) throw new Error(`IMPORT_J_EXISTING_WATCHER_READS_CONFLICT:${request.name}`);
    assertReplicaMatchesRequest(existing[1], request);
    return;
  }
  const requestHash = buildJurisdictionImportRequestHash(request);
  const importId = requestHash;
  const requestedDepository = request.contracts?.depository
    ? normalizeJurisdictionImportAddress(request.contracts.depository, 'DEPOSITORY')
    : undefined;
  if (requestedDepository) {
    for (const [name, replica] of env.state.jReplicas.entries()) {
      if (Number(replica.chainId) !== request.chainId) continue;
      const rawDepository = replica.contracts?.depository;
      if (!rawDepository) continue;
      const existingDepository = normalizeJurisdictionImportAddress(rawDepository, 'EXISTING_DEPOSITORY');
      if (existingDepository === requestedDepository) {
        throw new Error(
          `IMPORT_J_WATCHER_IDENTITY_CONFLICT:${request.name}:${name}:` +
          `${request.chainId}:${requestedDepository}`,
        );
      }
    }
  }
  env.infrastructure ??= {};
  env.infrastructure.pendingJurisdictionImports ??= new Map();
  const nameKey = jurisdictionNameKey(request.name);
  for (const pending of env.infrastructure.pendingJurisdictionImports.values()) {
    if (jurisdictionNameKey(pending.request.name) === nameKey) {
      if (pending.importId === importId && pending.requestHash === requestHash) return;
      throw new Error(`IMPORT_J_PENDING_CONFLICT:${request.name}`);
    }
    if (requestedDepository && pending.request.chainId === request.chainId && pending.request.contracts?.depository) {
      const pendingDepository = normalizeJurisdictionImportAddress(
        pending.request.contracts.depository,
        'PENDING_DEPOSITORY',
      );
      if (pendingDepository === requestedDepository) {
        throw new Error(
          `IMPORT_J_WATCHER_IDENTITY_CONFLICT:${request.name}:${pending.request.name}:` +
          `${request.chainId}:${requestedDepository}`,
        );
      }
    }
  }
  env.infrastructure.pendingJurisdictionImports.set(importId, {
    importId,
    requestHash,
    request,
  });
};

const markLocalJImportResultRuntimeTx = <T extends CompleteImportJRuntimeTx>(tx: T): T => {
  Object.defineProperty(tx, LOCAL_J_IMPORT_RESULT, { value: true, enumerable: false });
  return tx;
};

export const assertJImportResultRuntimeTxAuthorized = (
  runtimeTx: RuntimeTx,
  replay: boolean,
): void => {
  if (runtimeTx.type !== 'completeImportJ') return;
  if (
    replay ||
    (runtimeTx as RuntimeTx & { [LOCAL_J_IMPORT_RESULT]?: boolean })[LOCAL_J_IMPORT_RESULT]
  ) return;
  throw new Error('J_IMPORT_RESULT_EXTERNAL_INGRESS_REJECTED');
};

const requireNormalizedContracts = (
  contracts: JurisdictionImportRequest['contracts'],
): JurisdictionImportResult['contracts'] => {
  const normalized = normalizeJurisdictionImportContracts(contracts, true);
  if (!normalized) throw new Error('IMPORT_J_RPC_CONTRACTS_REQUIRED');
  return normalized;
};

const validateImportResult = (
  pending: PendingJurisdictionImport,
  raw: JurisdictionImportResult,
): JurisdictionImportResult => {
  const request = pending.request;
  if (
    raw.watcherLogQuorum !== (typeof request.rpcPolicy === 'object' ? request.rpcPolicy.min : undefined) ||
    raw.watcherReads !== request.watcherReads ||
    raw.importId !== pending.importId ||
    raw.requestHash !== pending.requestHash ||
    raw.name !== request.name ||
    raw.chainId !== request.chainId ||
    raw.ticker !== request.ticker ||
    safeStringify(raw.rpcs) !== safeStringify(request.rpcs) ||
    raw.blockTimeMs !== request.blockTimeMs
  ) throw new Error(`IMPORT_J_RESULT_INTENT_MISMATCH:${pending.importId}`);
  const contracts = requireNormalizedContracts(raw.contracts);
  if (request.contracts && safeStringify(contracts) !== safeStringify(request.contracts)) {
    throw new Error(`IMPORT_J_RESULT_CONTRACTS_MISMATCH:${pending.importId}`);
  }
  if (!/^(0|[1-9][0-9]*)$/.test(raw.blockNumber)) {
    throw new Error(`IMPORT_J_RESULT_BLOCK_NUMBER_INVALID:${raw.blockNumber}`);
  }
  const isBrowserVM = request.rpcs.length === 0;
  if (raw.watcherLogQuorum && raw.watcherReceiptCommitment) throw new Error('IMPORT_J_NATIVE_QUORUM_UNSUPPORTED');
  if (raw.watcherReceiptCommitment !== undefined &&
    (raw.watcherReceiptCommitment !== 'tron-rpc-attested' || isBrowserVM || raw.watcherConfirmationDepth !== 0)) {
    throw new Error('IMPORT_J_RESULT_RECEIPT_COMMITMENT_INVALID');
  }
  if (isBrowserVM) {
    if (!raw.stateRoot || !/^0x[0-9a-fA-F]{64}$/.test(raw.stateRoot)) {
      throw new Error('IMPORT_J_RESULT_STATE_ROOT_INVALID');
    }
    if (!raw.browserVMState) throw new Error('IMPORT_J_RESULT_BROWSERVM_STATE_MISSING');
  } else if (raw.stateRoot !== null || raw.browserVMState !== undefined) {
    throw new Error('IMPORT_J_RESULT_RPC_STATE_INVALID');
  }
  for (const [label, value] of [
    ['WATCHER_CONFIRMATION_DEPTH', raw.watcherConfirmationDepth],
    ['ENTITY_REGISTRY_DEPLOYMENT_BLOCK', raw.entityRegistryDeploymentBlock],
  ] as const) {
    const minimum = label === 'ENTITY_REGISTRY_DEPLOYMENT_BLOCK' ? 1 : 0;
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`IMPORT_J_RESULT_${label}_INVALID:${String(value)}`);
    }
  }
  if (
    request.entityRegistryDeploymentBlock !== undefined &&
    raw.entityRegistryDeploymentBlock !== request.entityRegistryDeploymentBlock
  ) {
    throw new Error(`IMPORT_J_RESULT_DEPLOYMENT_BLOCK_MISMATCH:${pending.importId}`);
  }
  if (!isBrowserVM && raw.rpcs.length > 0 && BigInt(raw.blockNumber) < BigInt(raw.entityRegistryDeploymentBlock - 1)) {
    throw new Error(
      `IMPORT_J_RESULT_BLOCK_BEFORE_DEPLOYMENT:${raw.blockNumber}:${raw.entityRegistryDeploymentBlock}`,
    );
  }
  raw.tokenRegistry = normalizeJurisdictionTokenRegistry(raw.tokenRegistry);
  // The result is local authority, but the rows price money: re-verify them
  // against the registry of the same result before they enter Runtime state.
  raw.usdReferenceTokens = verifyUsdReferenceTokens(raw.usdReferenceTokens, raw.tokenRegistry);
  return { ...structuredClone(raw), contracts };
};

const assertReplicaMatchesResult = (
  replica: JReplica,
  result: JurisdictionImportResult,
): void => {
  assertReplicaMatchesRequest(replica, result);
  if (
    replica.blockNumber.toString() !== result.blockNumber ||
    Number(replica.watcherConfirmationDepth) !== result.watcherConfirmationDepth ||
    replica.watcherLogQuorum !== result.watcherLogQuorum ||
    replica.watcherReads !== result.watcherReads ||
    replica.watcherReceiptCommitment !== result.watcherReceiptCommitment ||
    Number(replica.entityRegistryDeploymentBlock) !== result.entityRegistryDeploymentBlock ||
    safeStringify(replica.tokenRegistry) !== safeStringify(result.tokenRegistry) ||
    safeStringify(replica.usdReferenceTokens ?? []) !== safeStringify(result.usdReferenceTokens)
  ) throw new Error(`IMPORT_J_RESULT_EXISTING_REPLICA_CONFLICT:${result.name}`);
};

const assertWatcherIdentityAvailable = (
  env: RuntimeReplica,
  result: JurisdictionImportResult,
): void => {
  for (const [name, replica] of env.state.jReplicas.entries()) {
    if (Number(replica.chainId) !== result.chainId) continue;
    const rawDepository = replica.contracts?.depository;
    if (!rawDepository) continue;
    const depository = normalizeJurisdictionImportAddress(rawDepository, 'EXISTING_DEPOSITORY');
    if (depository !== result.contracts.depository) continue;
    throw new Error(
      `IMPORT_J_WATCHER_IDENTITY_CONFLICT:${result.name}:${name}:` +
      `${result.chainId}:${result.contracts.depository}`,
    );
  }
};

export const applyCompleteImportJurisdiction = (
  env: RuntimeReplica,
  runtimeTx: CompleteImportJRuntimeTx,
): void => {
  const existing = findJurisdictionReplica(env, runtimeTx.data.name);
  const pending = env.infrastructure?.pendingJurisdictionImports?.get(runtimeTx.data.importId);
  if (!pending) {
    if (existing) {
      assertReplicaMatchesResult(existing[1], runtimeTx.data);
      return;
    }
    throw new Error(`IMPORT_J_RESULT_STALE:${runtimeTx.data.importId}`);
  }
  const result = validateImportResult(pending, runtimeTx.data);
  if (existing) {
    assertReplicaMatchesResult(existing[1], result);
  } else {
    assertWatcherIdentityAvailable(env, result);
    const stateRoot = result.stateRoot ? ethers.getBytes(result.stateRoot) : null;
    env.state.jReplicas.set(result.name, {
      name: result.name,
      blockNumber: BigInt(result.blockNumber),
      stateRoot,
      mempool: [],
      blockDelayMs: 300,
      ...(result.blockTimeMs ? { blockTimeMs: result.blockTimeMs } : {}),
      lastBlockTimestamp: env.state.timestamp,
      position: { x: 0, y: 50, z: 0 },
      entityRegistryDeploymentBlock: result.entityRegistryDeploymentBlock,
      contracts: structuredClone(result.contracts),
      rpcs: [...result.rpcs],
      ...(result.watcherLogQuorum !== undefined ? { watcherLogQuorum: result.watcherLogQuorum } : {}),
      ...(result.watcherReads ? { watcherReads: result.watcherReads } : {}),
      chainId: result.chainId,
      watcherConfirmationDepth: result.watcherConfirmationDepth,
      ...(result.watcherReceiptCommitment ? { watcherReceiptCommitment: result.watcherReceiptCommitment } : {}),
      tokenRegistry: structuredClone(result.tokenRegistry),
      usdReferenceTokens: structuredClone(result.usdReferenceTokens),
    });
  }
  if (result.browserVMState) env.browserVMState = structuredClone(result.browserVMState);
  const infra = env.infrastructure;
  const pendingImports = infra?.pendingJurisdictionImports;
  if (infra && pendingImports) {
    pendingImports.delete(result.importId);
    if (pendingImports.size === 0) {
      delete infra.pendingJurisdictionImports;
    }
  }
  env.activeJurisdiction ||= result.name;
};

/** The watcher reads from the deployment of the registry on: a wallet must know every board registered there. */
const resolveInitialBlockNumber = (request: JurisdictionImportRequest): bigint => {
  if (request.rpcs.length === 0) return 0n;
  const deploymentBlock = request.entityRegistryDeploymentBlock;
  if (deploymentBlock === undefined) {
    throw new JurisdictionImportRejectedError('IMPORT_J_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_REQUIRED', request.name);
  }
  return BigInt(deploymentBlock - 1);
};

const assertAdapterAddresses = (
  adapter: JAdapter,
  request: JurisdictionImportRequest,
): JurisdictionImportResult['contracts'] => {
  const contracts = requireNormalizedContracts(adapter.addresses);
  if (request.contracts && safeStringify(contracts) !== safeStringify(request.contracts)) {
    throw new JurisdictionImportRejectedError('IMPORT_J_ADAPTER_CONTRACTS_MISMATCH', request.name);
  }
  return contracts;
};

const closePreparedAdapter = async (
  adapter: JAdapter,
  primaryError?: unknown,
): Promise<void> => {
  try {
    await adapter.close();
  } catch (closeError) {
    if (primaryError !== undefined) {
      throw new AggregateError([primaryError, closeError], 'IMPORT_J_PREPARE_AND_CLOSE_FAILED');
    }
    throw closeError;
  }
  if (primaryError !== undefined) throw primaryError;
};

const buildJurisdictionImportAdapterConfig = (
  request: JurisdictionImportRequest,
  isBrowserVM: boolean,
): JAdapterConfig => {
  const config: JAdapterConfig = {
    mode: isBrowserVM ? 'browservm' : 'rpc',
    chainId: request.chainId,
    ...(!isBrowserVM ? { watchOnly: true } : {}),
  };
  if (isBrowserVM) return config;

  const rpcUrl = request.rpcs[0];
  if (!rpcUrl) throw new JurisdictionImportRejectedError('IMPORT_J_RPC_MISSING', request.name);
  const contracts = requireNormalizedContracts(request.contracts);
  config.rpcUrl = rpcUrl;
  config.fromReplica = {
    name: request.name,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 300,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 50, z: 0 },
    contracts,
    rpcs: request.rpcs,
    chainId: request.chainId,
    ...(request.entityRegistryDeploymentBlock !== undefined
      ? { entityRegistryDeploymentBlock: request.entityRegistryDeploymentBlock }
      : {}),
  };
  return config;
};

/**
 * Reference rows for a J replica this process is about to create.
 * `deployedDevCatalogHere`: this process itself deployed the stack with the
 * development catalog, so it is the deployer that knows which contract is which
 * asset. Any other stack is priced only by the rows its jurisdictions.json
 * record pins; a stack with no record has none.
 */
export const resolveReplicaUsdReferenceTokens = async (
  deployedDevCatalogHere: boolean,
  chainId: number,
  depository: string,
  tokenRegistry: readonly JTokenInfo[],
): Promise<UsdReferenceToken[]> =>
  deployedDevCatalogHere
    ? devCatalogUsdReferenceTokens({ chainId }, tokenRegistry)
    : verifyUsdReferenceTokens(await resolveJurisdictionUsdReferenceTokens(chainId, depository), tokenRegistry);

const requireWatcherConfirmationDepth = (
  adapter: JAdapter,
  request: JurisdictionImportRequest,
): number => {
  const depth = adapter.getFinalityDepth?.();
  if (depth === undefined || !Number.isSafeInteger(depth) || depth < 0) {
    throw new JurisdictionImportRejectedError('IMPORT_J_FINALITY_POLICY_MISSING', request.name);
  }
  return depth;
};

const buildPreparedJurisdictionImportResult = async (
  pending: PendingJurisdictionImport,
  adapter: JAdapter,
  isBrowserVM: boolean,
): Promise<JurisdictionImportResult> => {
  const request = pending.request;
  const contracts = assertAdapterAddresses(adapter, request);
  const watcherConfirmationDepth = requireWatcherConfirmationDepth(adapter, request);
  const stateRootBytes = adapter.captureStateRoot ? await adapter.captureStateRoot() : null;
  if (isBrowserVM && !(stateRootBytes instanceof Uint8Array && stateRootBytes.length === 32)) {
    throw new JurisdictionImportRejectedError('IMPORT_J_STATE_ROOT_UNAVAILABLE', request.name);
  }
  if (!isBrowserVM && stateRootBytes !== null) {
    throw new JurisdictionImportRejectedError('IMPORT_J_RPC_STATE_ROOT_UNEXPECTED', request.name);
  }
  const entityRegistryDeploymentBlock = adapter.entityRegistryDeploymentBlock;
  if (!Number.isSafeInteger(entityRegistryDeploymentBlock) || entityRegistryDeploymentBlock < 1) {
    throw new JurisdictionImportRejectedError('IMPORT_J_ENTITY_REGISTRY_DEPLOYMENT_BLOCK_INVALID', request.name);
  }
  const browserVMState = isBrowserVM ? await adapter.dumpState() : undefined;
  const tokenRegistry = await adapter.getTokenRegistry();
  const usdReferenceTokens = await resolveReplicaUsdReferenceTokens(
    isBrowserVM, request.chainId, contracts.depository, tokenRegistry,
  );
  if (isBrowserVM && (!browserVMState || typeof browserVMState === 'string')) {
    throw new JurisdictionImportRejectedError('IMPORT_J_BROWSERVM_STATE_UNAVAILABLE', request.name);
  }
  return {
    importId: pending.importId,
    requestHash: pending.requestHash,
    name: request.name,
    chainId: request.chainId,
    ticker: request.ticker,
    rpcs: [...request.rpcs],
    ...(typeof request.rpcPolicy === 'object' ? { watcherLogQuorum: request.rpcPolicy.min } : {}),
    ...(request.watcherReads === 'every-block' ? { watcherReads: request.watcherReads } : {}),
    ...(request.blockTimeMs ? { blockTimeMs: request.blockTimeMs } : {}),
    blockNumber: resolveInitialBlockNumber(request).toString(),
    stateRoot: stateRootBytes ? ethers.hexlify(stateRootBytes) : null,
    watcherConfirmationDepth,
    ...(adapter.mode === 'tron' ? { watcherReceiptCommitment: 'tron-rpc-attested' as const } : {}),
    tokenRegistry,
    usdReferenceTokens,
    entityRegistryDeploymentBlock,
    contracts,
    ...(browserVMState && typeof browserVMState !== 'string'
      ? { browserVMState: structuredClone(browserVMState) }
      : {}),
  };
};

const prepareJurisdictionImportResult = async (
  pending: PendingJurisdictionImport,
): Promise<{ result: JurisdictionImportResult; adapter: JAdapter }> => {
  const request = pending.request;
  const isBrowserVM = request.rpcs.length === 0;
  jurisdictionImportLog.info('jurisdiction.import_start', {
    name: request.name,
    chainId: request.chainId,
    mode: isBrowserVM ? 'browservm' : 'rpc',
  });
  const adapterConfig = buildJurisdictionImportAdapterConfig(request, isBrowserVM);
  const adapter = await createJAdapterThroughPort(adapterConfig, {
    context: `importJ:${request.name}`,
    attempts: typeof window !== 'undefined' ? 5 : 3,
    onRetry: (attempt, attempts, error) => {
      jurisdictionImportLog.warn('jurisdiction.import_retry', {
        name: request.name,
        chainId: request.chainId,
        attempt,
        attempts,
        error: errorMessage(error),
      });
    },
  });
  let result: JurisdictionImportResult | undefined;
  let primaryError: unknown;
  try {
    result = await buildPreparedJurisdictionImportResult(pending, adapter, isBrowserVM);
  } catch (error) {
    primaryError = error;
  }
  if (primaryError !== undefined || !result) {
    await closePreparedAdapter(adapter, primaryError ?? new Error(`IMPORT_J_RESULT_MISSING:${request.name}`));
  }
  if (!result) throw new Error(`IMPORT_J_RESULT_MISSING:${request.name}`);
  return { result, adapter };
};

const rejectedImportCode = (error: unknown): string | null => {
  const causes = error instanceof AggregateError ? error.errors : [error];
  const rejected = causes.find((cause): cause is JurisdictionImportRejectedError =>
    cause instanceof JurisdictionImportRejectedError);
  return rejected?.code ?? null;
};

/**
 * Materialization is external I/O against an operator- or user-supplied RPC,
 * run before every frame: a failure must never leave the loop. A typed
 * contradiction is not retried in this process; anything else backs off.
 */
export const closePreparedJurisdictionAdapters = async (env: RuntimeReplica): Promise<void> => {
  const preparedMap = env.infrastructure?.preparedJAdapters;
  if (!preparedMap || preparedMap.size === 0) return;
  const adapters = [...preparedMap.values()];
  preparedMap.clear();
  const settled = await Promise.allSettled(adapters.map(adapter => adapter.close()));
  const errors = settled
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map(result => (result.reason instanceof Error ? result.reason : new Error(String(result.reason))));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'PREPARED_JADAPTERS_CLOSE_FAILED');
};

const closePreparedBestEffort = async (name: string, adapter: JAdapter): Promise<void> => {
  try {
    await adapter.close();
  } catch (error) {
    jurisdictionImportLog.error('jurisdiction.prepared_adapter_close_failed', {
      name,
      error: errorMessage(error),
    });
  }
};

const closeRejectedPreparedAdapter = async (env: RuntimeReplica, name: string): Promise<void> => {
  const preparedMap = env.infrastructure?.preparedJAdapters;
  const key = jurisdictionNameKey(name);
  const prepared = preparedMap?.get(key);
  if (!prepared) return;
  preparedMap?.delete(key);
  await closePreparedBestEffort(name, prepared);
};

const recordImportFailure = (env: RuntimeReplica, intent: PendingJurisdictionImport, error: unknown, now: number): void => {
  const failures = ensureRuntimeInfrastructure(env).jurisdictionImportFailures ??= new Map();
  const count = (failures.get(intent.importId)?.failures ?? 0) + 1;
  const code = rejectedImportCode(error);
  const failure: JurisdictionImportFailure = code
    ? { category: 'rejected', code, message: errorMessage(error), failures: count, retryAt: null }
    : {
        category: 'transient',
        code: 'IMPORT_J_MATERIALIZE_UNAVAILABLE',
        message: errorMessage(error),
        failures: count,
        retryAt: now + Math.min(IMPORT_RETRY_MAX_MS, IMPORT_RETRY_BASE_MS * 2 ** (count - 1)),
      };
  failures.set(intent.importId, failure);
  jurisdictionImportLog.error('jurisdiction.import_failed', {
    name: intent.request.name,
    chainId: intent.request.chainId,
    ...failure,
  });
};

const importIsDue = (env: RuntimeReplica, importId: string, now: number): boolean => {
  const failure = env.infrastructure?.jurisdictionImportFailures?.get(importId);
  return !failure || (failure.retryAt !== null && failure.retryAt <= now);
};

export const hasDueJurisdictionImport = (env: RuntimeReplica): boolean => {
  const now = jSubmitDueClockMs(env);
  return [...(env.infrastructure?.pendingJurisdictionImports?.keys() ?? [])]
    .some(importId => importIsDue(env, importId, now));
};

export const getNextJurisdictionImportRetryAt = (env: RuntimeReplica): number | null => {
  const retries = [...(env.infrastructure?.pendingJurisdictionImports?.keys() ?? [])]
    .flatMap(importId => env.infrastructure?.jurisdictionImportFailures?.get(importId)?.retryAt ?? []);
  return retries.length > 0 ? Math.min(...retries) : null;
};

const pruneSettledImportFailures = (env: RuntimeReplica): void => {
  const failures = env.infrastructure?.jurisdictionImportFailures;
  if (!failures) return;
  for (const importId of failures.keys()) {
    if (!env.infrastructure?.pendingJurisdictionImports?.has(importId)) failures.delete(importId);
  }
};

export const materializePendingJurisdictionImportResults = async (
  env: RuntimeReplica,
  enqueue: (runtimeTx: CompleteImportJRuntimeTx) => void,
): Promise<void> => {
  pruneSettledImportFailures(env);
  const pending = env.infrastructure?.pendingJurisdictionImports;
  if (!pending || pending.size === 0) return;
  const now = jSubmitDueClockMs(env);
  const queuedIds = new Set(requireRuntimeMempool(env).runtimeTxs
    .filter((tx): tx is CompleteImportJRuntimeTx => tx.type === 'completeImportJ')
    .map(tx => tx.data.importId));
  const ordered = [...pending.values()].sort((left, right) =>
    jurisdictionNameKey(left.request.name).localeCompare(jurisdictionNameKey(right.request.name)) ||
    left.importId.localeCompare(right.importId));
  const due = ordered.filter(intent => !queuedIds.has(intent.importId) && importIsDue(env, intent.importId, now));
  if (due.length === 0) return;
  // Fetch independent jurisdiction metadata in parallel, then record failures
  // and enqueue completeImportJ strictly in deterministic `ordered` order.
  const settled = await Promise.allSettled(due.map(intent => prepareJurisdictionImportResult(intent)));
  for (let index = 0; index < due.length; index += 1) {
    const intent = due[index];
    const outcome = settled[index];
    if (!intent || !outcome) continue;
    if (outcome.status === 'rejected') {
      recordImportFailure(env, intent, outcome.reason, now);
      if (rejectedImportCode(outcome.reason)) {
        await closeRejectedPreparedAdapter(env, intent.request.name);
      }
      continue;
    }
    const { result, adapter } = outcome.value;
    env.infrastructure?.jurisdictionImportFailures?.delete(intent.importId);
    const preparedAdapters = ensureRuntimeInfrastructure(env).preparedJAdapters ??= new Map();
    const adapterKey = jurisdictionNameKey(result.name);
    const previousPrepared = preparedAdapters.get(adapterKey);
    preparedAdapters.set(adapterKey, adapter);
    if (previousPrepared && previousPrepared !== adapter) {
      await closePreparedBestEffort(result.name, previousPrepared);
    }
    enqueue(markLocalJImportResultRuntimeTx({ type: 'completeImportJ', data: result }));
    jurisdictionImportLog.info('jurisdiction.ready', {
      name: result.name,
      chainId: result.chainId,
      blockNumber: result.blockNumber,
    });
    queuedIds.add(intent.importId);
  }
};
