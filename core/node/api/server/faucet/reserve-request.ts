import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeInput, RuntimeReplica } from '../../../../runtime/types';
import type { JAdapter } from '../../../../jurisdiction/adapter';
import { safeStringify } from '../../../../protocol/serialization';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { getPerfMs } from '../../../../support/time';
import { resolveEntityProposerId } from '../../../../runtime/delivery/entity-output-signer';
import { formatTimingMs, isEntityId32 } from '../utils';
import { faucetFailureBody } from './failure';
import { getFaucetHubProfiles } from './hubs';
import {
  parseReserveFaucetAmount,
  waitForReserveUpdatedEvidence,
  type TokenCatalogEntry,
} from './reserve-evidence';
import {
  waitForEntityBroadcastWindow,
  waitForJBatchClear,
  waitForReserveUpdate,
  waitForRuntimeIdle,
} from './reserve-waits';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';

const faucetLog = createStructuredLogger('server.faucet');
const INVALID_AMOUNT_ERROR = 'Invalid amount: expected a positive decimal within the token precision';

export type ReserveJurisdictionTarget = Readonly<{
  adapter: JAdapter | null;
  activeHubEntityIds: string[];
  ensureTokenCatalog: () => Promise<TokenCatalogEntry[]>;
}>;

export type ReserveFaucetDependencies = {
  req: Request;
  env: RuntimeReplica;
  adapter: JAdapter;
  headers: HeadersInit;
  activeHubEntityIds: string[];
  ensureTokenCatalog: () => Promise<TokenCatalogEntry[]>;
  resolveJurisdiction?: (jurisdiction: string) => ReserveJurisdictionTarget | null;
  validateRuntimeInputAdmission: (env: RuntimeReplica, runtimeInput: RuntimeInput) => void;
  enqueueRuntimeInput: (env: RuntimeReplica, runtimeInput: RuntimeInput) => void;
};

type ReserveRequest = {
  userEntityId: string;
  jurisdiction?: string;
  tokenId: number;
  tokenSymbol: string | undefined;
  amount: string;
  requestId: string;
};

type AdmittedReserveRequest = ReserveRequest & {
  adapter: JAdapter;
  amountWei: bigint;
  hubEntityId: string;
  hubSignerId: string;
  previousUserReserve: bigint;
  startedAt: number;
};

const failure = (
  headers: HeadersInit,
  status: number,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
): Response => new Response(
  safeStringify(faucetFailureBody({
    code,
    error,
    ...(extra ? { extra } : {}),
  })),
  { status, headers },
);

const parseRequest = async (req: Request, headers: HeadersInit): Promise<ReserveRequest | Response> => {
  const body: unknown = await req.json();
  if (!body || typeof body !== 'object') {
    return failure(headers, 400, 'FAUCET_USER_ENTITY_ID_REQUIRED', 'Missing userEntityId');
  }
  const value = body as Record<string, unknown>;
  if (!isEntityId32(value['userEntityId'])) {
    return failure(headers, 400, 'FAUCET_USER_ENTITY_ID_INVALID', 'Invalid userEntityId');
  }
  const rawTokenId = value['tokenId'] ?? 1;
  const tokenId = typeof rawTokenId === 'number' ? rawTokenId : Number(rawTokenId);
  if (!Number.isSafeInteger(tokenId) || tokenId < 0) {
    return failure(headers, 400, 'FAUCET_INVALID_TOKEN_ID', 'Invalid tokenId');
  }
  const amount = value['amount'] ?? '100';
  if (typeof amount !== 'string' && typeof amount !== 'number') {
    return failure(headers, 400, 'FAUCET_AMOUNT_INVALID', INVALID_AMOUNT_ERROR);
  }
  if (value['jurisdiction'] !== undefined && typeof value['jurisdiction'] !== 'string') {
    return failure(headers, 400, 'FAUCET_JURISDICTION_INVALID', 'Invalid jurisdiction');
  }
  const jurisdiction = typeof value['jurisdiction'] === 'string' ? value['jurisdiction'].trim() : undefined;
  if (value['jurisdiction'] !== undefined && !jurisdiction) {
    return failure(headers, 400, 'FAUCET_JURISDICTION_INVALID', 'Invalid jurisdiction');
  }
  const idempotencyHeader = (
    req.headers.get('idempotency-key') ??
    req.headers.get('x-idempotency-key') ??
    ''
  ).trim();
  if (idempotencyHeader && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyHeader)) {
    return failure(headers, 400, 'FAUCET_IDEMPOTENCY_KEY_INVALID', 'Invalid idempotency-key header');
  }
  return {
    userEntityId: value['userEntityId'],
    ...(jurisdiction ? { jurisdiction } : {}),
    tokenId,
    tokenSymbol: typeof value['tokenSymbol'] === 'string' ? value['tokenSymbol'] : undefined,
    amount: String(amount).trim(),
    requestId: idempotencyHeader || globalThis.crypto.randomUUID(),
  };
};

const resolveToken = (
  request: ReserveRequest,
  catalog: TokenCatalogEntry[],
  headers: HeadersInit,
): { tokenId: number; amountWei: bigint } | Response => {
  const byId = catalog.find(token => Number(token.tokenId) === request.tokenId);
  const bySymbol = request.tokenSymbol
    ? catalog.find(token => token.symbol?.toUpperCase() === request.tokenSymbol?.toUpperCase())
    : undefined;
  const token = byId ?? bySymbol;
  const tokenId = Number(token?.tokenId);
  if (!token || !Number.isSafeInteger(tokenId) || tokenId < 0) {
    return failure(headers, 400, 'FAUCET_TOKEN_UNKNOWN', 'Unknown token for faucet', {
      tokenId: request.tokenId,
      tokenSymbol: request.tokenSymbol,
    });
  }
  // A malformed amount reached parseUnits and surfaced as an unhandled 500.
  const amountWei = parseReserveFaucetAmount(request.amount, token);
  if (amountWei === null) return failure(headers, 400, 'FAUCET_AMOUNT_INVALID', INVALID_AMOUNT_ERROR);
  return { tokenId, amountWei };
};

const resolveTarget = (
  deps: ReserveFaucetDependencies,
  jurisdiction: string | undefined,
): { adapter: JAdapter; activeHubEntityIds: string[]; ensureTokenCatalog: () => Promise<TokenCatalogEntry[]> } | Response => {
  if (!jurisdiction || !deps.resolveJurisdiction) {
    return { adapter: deps.adapter, activeHubEntityIds: deps.activeHubEntityIds, ensureTokenCatalog: deps.ensureTokenCatalog };
  }
  const target = deps.resolveJurisdiction(jurisdiction);
  if (!target) {
    return failure(deps.headers, 400, 'FAUCET_JURISDICTION_UNKNOWN', `Unknown jurisdiction: ${jurisdiction}`);
  }
  if (!target.adapter) {
    return failure(deps.headers, 503, 'FAUCET_J_ADAPTER_NOT_INITIALIZED', `J-adapter not initialized for ${jurisdiction}`);
  }
  return { adapter: target.adapter, activeHubEntityIds: target.activeHubEntityIds, ensureTokenCatalog: target.ensureTokenCatalog };
};

const admitRequest = async (
  deps: ReserveFaucetDependencies,
  request: ReserveRequest,
): Promise<AdmittedReserveRequest | Response> => {
  const resolved = resolveTarget(deps, request.jurisdiction);
  if (resolved instanceof Response) return resolved;
  const token = resolveToken(request, await resolved.ensureTokenCatalog(), deps.headers);
  if (token instanceof Response) return token;
  const localAdmission = await withRuntimeCommittedRead(deps.env, () => {
    const hubs = getFaucetHubProfiles(deps.env, resolved.activeHubEntityIds);
    const [firstHub] = hubs;
    if (!firstHub) {
      return failure(
        deps.headers,
        503,
        'FAUCET_HUBS_EMPTY',
        'No faucet hub available',
        {
          profiles: deps.env.gossip?.getProfiles?.()?.length || 0,
          activeHubEntityIds: resolved.activeHubEntityIds,
        },
      );
    }
    const hubEntityId = firstHub.entityId;
    const hubSignerId = resolveEntityProposerId(
      deps.env,
      hubEntityId,
      'faucet-reserve',
    );
    const hubReplica = Array.from(deps.env.state.eReplicas.values())
      .find(replica => replica.entityId === hubEntityId);
    const hubReserve = hubReplica?.state.reserves.get(token.tokenId) ?? 0n;
    if (hubReserve < token.amountWei) {
      return failure(
        deps.headers,
        409,
        'FAUCET_HUB_INSUFFICIENT_RESERVES',
        `Hub has insufficient reserves for token ${token.tokenId}`,
        {
          have: hubReserve.toString(),
          need: token.amountWei.toString(),
          requestId: request.requestId,
        },
      );
    }
    return { hubEntityId, hubSignerId };
  });
  if (localAdmission instanceof Response) return localAdmission;
  const previousUserReserve = await resolved.adapter.getReserves(
    request.userEntityId,
    token.tokenId,
  );
  return {
    ...request,
    ...token,
    ...localAdmission,
    adapter: resolved.adapter,
    previousUserReserve,
    startedAt: getPerfMs(),
  };
};

const entityInput = (
  request: AdmittedReserveRequest,
  entityTxs: EntityTx[],
): RuntimeInput => ({
  runtimeTxs: [],
  entityInputs: [{
    entityId: request.hubEntityId,
    signerId: request.hubSignerId,
    entityTxs,
  }],
});

const enqueueValidatedInput = (
  deps: ReserveFaucetDependencies,
  runtimeInput: RuntimeInput,
): void => {
  // HTTP is an untrusted source boundary. Admission must run before the input
  // reaches the one Runtime mempool; the frame reducer must not discover a
  // malformed faucet instruction after unrelated valid work was queued.
  deps.validateRuntimeInputAdmission(deps.env, runtimeInput);
  deps.enqueueRuntimeInput(deps.env, runtimeInput);
};

const dispatchReserveBatch = async (
  deps: ReserveFaucetDependencies,
  request: AdmittedReserveRequest,
): Promise<Response | null> => {
  enqueueValidatedInput(deps, entityInput(request, [{
    type: 'r2r',
    data: {
      toEntityId: request.userEntityId,
      tokenId: request.tokenId,
      amount: request.amountWei,
    },
  }]));
  if (!await waitForRuntimeIdle(deps.env, request.adapter)) {
    faucetLog.warn('reserve.runtime_idle_timeout', { requestId: request.requestId });
  }
  if (!await waitForEntityBroadcastWindow(deps.env, request.adapter, request.hubEntityId)) {
    return failure(deps.headers, 504, 'FAUCET_SENT_BATCH_TIMEOUT', 'Hub sentBatch did not clear in time', {
      requestId: request.requestId,
    });
  }
  enqueueValidatedInput(deps, entityInput(request, [{ type: 'j_broadcast', data: {} }]));
  if (!await waitForRuntimeIdle(deps.env, request.adapter)) {
    faucetLog.warn('reserve.broadcast_idle_timeout', { requestId: request.requestId });
  }
  if (!await waitForJBatchClear(deps.env, request.adapter)) {
    return failure(deps.headers, 504, 'FAUCET_J_BATCH_TIMEOUT', 'J-batch did not broadcast in time', {
      requestId: request.requestId,
    });
  }
  return null;
};

const confirmReserve = async (
  deps: ReserveFaucetDependencies,
  request: AdmittedReserveRequest,
): Promise<Response> => {
  const expectedMin = request.previousUserReserve + request.amountWei;
  // Native inclusion and the watcher's receipt can take several blocks. Share
  // one bounded minute: ten seconds expired before an ordinary Sepolia block.
  const deadline = getPerfMs() + 60_000;
  const updated = await waitForReserveUpdate(
    request.adapter,
    request.userEntityId,
    request.tokenId,
    expectedMin,
    Math.max(0, deadline - getPerfMs()),
  );
  if (updated === null) {
    return failure(deps.headers, 504, 'FAUCET_RESERVE_UPDATE_TIMEOUT',
      'Reserve update not confirmed on-chain', { requestId: request.requestId });
  }
  const event = await waitForReserveUpdatedEvidence(
    deps.env,
    request.userEntityId,
    request.tokenId,
    expectedMin,
    Math.max(0, deadline - getPerfMs()),
  );
  if (!event) {
    return failure(deps.headers, 500, 'FAUCET_RESERVE_EVENT_MISSING', 'RESERVE_EVENT_MISSING', {
      requestId: request.requestId,
      entityId: request.userEntityId,
      tokenId: request.tokenId,
      expectedMin: expectedMin.toString(),
      updatedReserve: updated.toString(),
    });
  }
  faucetLog.info('reserve.accepted', {
    requestId: request.requestId,
    totalMs: formatTimingMs(getPerfMs() - request.startedAt),
    updatedReserve: updated.toString(),
  });
  return new Response(safeStringify({
    success: true,
    type: 'reserve',
    amount: request.amount,
    tokenId: request.tokenId,
    from: `${request.hubEntityId.slice(0, 16)}...`,
    to: `${request.userEntityId.slice(0, 16)}...`,
    requestId: request.requestId,
    events: [event],
  }), { headers: deps.headers });
};

export const runReserveFaucetRequest = async (deps: ReserveFaucetDependencies): Promise<Response> => {
  const parsed = await parseRequest(deps.req, deps.headers);
  if (parsed instanceof Response) return parsed;
  const admitted = await admitRequest(deps, parsed);
  if (admitted instanceof Response) return admitted;
  faucetLog.info('reserve.request', {
    requestId: admitted.requestId,
    hub: shortId(admitted.hubEntityId, 8),
    user: shortId(admitted.userEntityId, 8),
    tokenId: admitted.tokenId,
    amount: admitted.amount,
  });
  const dispatchFailure = await dispatchReserveBatch(deps, admitted);
  return dispatchFailure ?? confirmReserve(deps, admitted);
};
