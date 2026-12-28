import { simulateCustomContract } from '../../../runtime/clause-lab/simulation';
import { CUSTOM_CONTRACT_TEMPLATES } from '../../../runtime/clause-lab/templates';
import { requireBoundaryRecord } from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import { isSameOriginAssistantRequest } from './assistant/policy';
import { readBoundedBodyText } from '../../../support/net/http-body-limit';
import type { RuntimeReplica } from '../../../runtime/types';
import type { ClauseSimulationInput, CompiledClause } from '../../../runtime/clause-lab/types';

const CLAUSE_COMPILE_TIMEOUT_MS = 30_000;
const DEFAULT_CLAUSE_WORKER_URL = new URL('./clause-lab-worker.ts', import.meta.url).href;

export type ClauseContractsApiOptions = Readonly<{
  compileTimeoutMs?: number;
  workerUrl?: string;
}>;

let compilerBusy = false;

type WorkerReply =
  | { ok: true; artifact: CompiledClause }
  | { ok: false; error: string };

/**
 * Run synchronous solc (AST + viaIR) in a disposable Worker so public Clause Lab
 * requests can never freeze the orchestrator event loop (node-1-1).
 */
export const compileClauseInWorker = (
  source: string,
  contractName: string,
  options?: ClauseContractsApiOptions,
): Promise<CompiledClause> =>
  new Promise<CompiledClause>((resolve, reject) => {
    const timeoutMs = options?.compileTimeoutMs ?? CLAUSE_COMPILE_TIMEOUT_MS;
    const workerUrl = options?.workerUrl ?? DEFAULT_CLAUSE_WORKER_URL;
    let settled = false;
    const worker = new Worker(workerUrl, { type: 'module' });
    const cleanup = () => {
      clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.removeEventListener('close', onClose);
      worker.terminate();
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('CLAUSE_COMPILE_WORKER_CLOSED'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`CLAUSE_COMPILE_TIMEOUT:${timeoutMs}`));
    }, timeoutMs);
    timer.unref?.();
    worker.addEventListener('close', onClose);
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      if (settled) return;
      settled = true;
      cleanup();
      const reply = event.data;
      if (reply?.ok) resolve(reply.artifact);
      else reject(new Error(reply?.error || 'CLAUSE_COMPILE_FAILED'));
    };
    worker.onerror = (event: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(event.message || 'CLAUSE_COMPILE_WORKER_FAILED'));
    };
    worker.postMessage({ source, contractName });
  });
const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  if (!request.body || !request.headers.get('content-type')?.startsWith('application/json')) throw new Error('CLAUSE_JSON_REQUIRED');
  const text = await readBoundedBodyText(request, {
    maxBytes: 131072,
    requireBody: true,
    onMissingBody: () => new Error('CLAUSE_JSON_REQUIRED'),
    onTooLarge: () => new Error('CLAUSE_REQUEST_TOO_LARGE'),
  });
  return requireBoundaryRecord(JSON.parse(text), 'CLAUSE_REQUEST');
};

const requireDomain = (data: Record<string, unknown>, env: RuntimeReplica | null) => {
  const chainId = Number(data['chainId']); const depositoryAddress = String(data['depositoryAddress']);
  const matches = [...(env?.state.jReplicas.values() ?? [])].filter(j => Number(j.chainId) === chainId &&
    j.contracts?.depository?.toLowerCase() === depositoryAddress.toLowerCase());
  const jurisdiction = matches[0];
  if (matches.length !== 1 || !jurisdiction) throw new Error('CLAUSE_JURISDICTION_NOT_FOUND');
  const rpcUrl = jurisdiction.rpcs?.find(url => /^https?:\/\//.test(url));
  if (!rpcUrl) throw new Error('CLAUSE_RPC_UNAVAILABLE');
  return { chainId, depositoryAddress, rpcUrl };
};
const INT_STR_RE = /^-?(?:0|[1-9][0-9]*)$/;
const isLoopbackRequestUrl = (rawUrl: string): boolean => {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
};
const simulationInput = (row: Record<string, unknown>, env: RuntimeReplica | null): Omit<ClauseSimulationInput, 'artifact'> => {
  const data = requireBoundaryRecord(row['simulation'], 'CLAUSE_SIMULATION');
  const { chainId, depositoryAddress, rpcUrl } = requireDomain(data, env);
  if (
    !Array.isArray(data['tokenIds']) || !Array.isArray(data['deltas'])
    || data['tokenIds'].length > 128 || data['deltas'].length !== data['tokenIds'].length
  ) throw new Error('CLAUSE_TOKEN_INPUT_INVALID');
  const timestamp = Number(data['timestamp']);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new Error('CLAUSE_TIMESTAMP_INVALID');
  const tokenIds = data['tokenIds'].map(value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 0 || id > 65_535) throw new Error('CLAUSE_TOKEN_INPUT_INVALID');
    return id;
  });
  const deltas = data['deltas'].map(value => {
    if (typeof value !== 'bigint' && typeof value !== 'string' && typeof value !== 'number') {
      throw new Error('CLAUSE_TOKEN_INPUT_INVALID');
    }
    const text = String(value);
    if (!INT_STR_RE.test(text)) throw new Error('CLAUSE_TOKEN_INPUT_INVALID');
    return BigInt(text);
  });
  return { chainId, depositoryAddress, rpcUrl, transformerAddress: String(data['transformerAddress']),
    leftEntity: String(data['leftEntity']), rightEntity: String(data['rightEntity']), timestamp,
    tokenIds, deltas,
    encodedBatch: String(data['encodedBatch']), leftArguments: String(data['leftArguments']), rightArguments: String(data['rightArguments']) };
};

export const handleCustomContractsApi = async (
  req: Request,
  path: string,
  env: RuntimeReplica | null,
  options?: ClauseContractsApiOptions,
): Promise<Response | null> => {
  if (!path.startsWith('/api/clause-lab/')) return null;
  const reply = (value: unknown, status = 200) => new Response(safeStringify(value), { status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  if (path === '/api/clause-lab/templates' && req.method === 'GET') return reply({ success: true, templates: CUSTOM_CONTRACT_TEMPLATES });
  if (req.method !== 'POST' || !['/api/clause-lab/compile', '/api/clause-lab/simulate'].includes(path)) return reply({ error: 'CLAUSE_ROUTE_INVALID' }, 404);
  const hasOriginSignal = Boolean(req.headers.get('origin') || req.headers.get('sec-fetch-site'));
  if (!isSameOriginAssistantRequest(req) || (!hasOriginSignal && !isLoopbackRequestUrl(req.url))) {
    return reply({ error: 'CLAUSE_ORIGIN_REJECTED' }, 403);
  }
  if (compilerBusy) return reply({ error: 'CLAUSE_COMPILER_BUSY' }, 429);
  compilerBusy = true;
  try {
    const body = await readBody(req);
    if (typeof body['source'] !== 'string' || typeof body['contractName'] !== 'string') throw new Error('CLAUSE_SOURCE_REQUIRED');
    const artifact = await compileClauseInWorker(body['source'], body['contractName'], options);
    if (path.endsWith('/compile')) return reply({ success: true, artifact });
    const result = await simulateCustomContract({ artifact, ...simulationInput(body, env) });
    return reply({ success: true, ...result, codeHash: artifact.codeHash });
  } catch (error) {
    return reply({ success: false, error: error instanceof Error ? error.message : String(error) }, 400);
  } finally { compilerBusy = false; }
};
