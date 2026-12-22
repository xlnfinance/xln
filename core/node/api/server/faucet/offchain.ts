import { asTokenId } from '../../../../protocol/units';
import type { EntityTx } from '../../../../types/entity-tx';
import type { RuntimeReplica, RuntimeInput } from '../../../../runtime/types';
import { safeStringify } from '../../../../protocol/serialization';
import type { Profile } from '../../../../entity/profile';
import { pushDebugEvent, type RelayStore } from '../../../network/relay/store';
import { normalizeRuntimeId } from '../../../network/p2p/auth/runtime-id';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { getPerfMs } from '../../../../support/time';
import { encodeRebalancePolicyMemo } from '../../../../extensions/rebalance/policy';
import { resolveEntityProposerId } from '../../../../runtime/delivery/entity-output-signer';
import { getErrorMessage, isEntityId32 } from '../utils';
import { getAccountReplica, getEntityOutCapacity, getEntityReplicaById, hasAccount } from '../entities/lookup';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import {
  describeOffchainFaucetAccountState,
  shouldRejectOffchainFaucetForSettledCapacity,
} from './offchain-admission';
import { faucetFailureBody } from './failure';
import { parsePositiveDecimalUnits } from '../../../../protocol/boundary/positive-decimal';
import { getTokenInfo } from '../../../../account/utils';
import { getDefaultRebalanceBaseFeeForToken } from '../../../../account/config/defaults';

const faucetLog = createStructuredLogger('server.faucet');

type OffchainFaucetHandlerInput = {
  req: Request;
  env: RuntimeReplica | null;
  headers: HeadersInit;
  relayStore: RelayStore;
  enqueueRuntimeInput: (env: RuntimeReplica, runtimeInput: RuntimeInput) => void;
  validateRuntimeInputAdmission: (env: RuntimeReplica, runtimeInput: RuntimeInput) => void;
  getCurrentRuntimeHeight: (env: RuntimeReplica | null) => number;
};

type FaucetRequest = {
  requestId: string;
  userEntityId: string;
  userRuntimeId: string;
  requestedHubId: string;
  tokenId: number;
  amount: string;
  amountWei: bigint;
};

type FaucetHub = {
  entityId: string;
  signerId: string;
};

type FaucetAccountAdmission = {
  accountState: ReturnType<typeof describeOffchainFaucetAccountState>;
  amountWei: bigint;
  currentOutCapacity: bigint;
};

type FaucetFailure = { ok: false; response: Response };
type FaucetPhase<T> = { ok: true; value: T } | FaucetFailure;

const fail = (
  headers: HeadersInit,
  status: number,
  body: Parameters<typeof faucetFailureBody>[0],
): FaucetFailure => ({
  ok: false,
  response: new Response(safeStringify(faucetFailureBody(body)), { status, headers }),
});

const resolveUserRuntimeId = (
  env: RuntimeReplica,
  userEntityId: string,
  runtimeId: unknown,
): string => {
  const explicit = normalizeRuntimeId(runtimeId);
  if (explicit) return explicit;
  const profile = (env.gossip?.getProfiles() || []).find(
    (candidate: Profile) => String(candidate?.entityId || '').toLowerCase() === userEntityId,
  );
  return normalizeRuntimeId(profile?.runtimeId);
};

const parseFaucetRequest = async (
  input: OffchainFaucetHandlerInput & { env: RuntimeReplica },
): Promise<FaucetPhase<FaucetRequest>> => {
  const body = await input.req.json() as Record<string, unknown>;
  const userEntityId = body['userEntityId'];
  const requestedHubEntityId = body['hubEntityId'];
  if (!userEntityId) {
    return fail(input.headers, 400, {
      code: 'FAUCET_USER_ENTITY_ID_REQUIRED',
      error: 'Missing userEntityId',
    });
  }
  if (!isEntityId32(userEntityId)) {
    return fail(input.headers, 400, {
      error: `Invalid userEntityId: expected bytes32 hex, got "${String(userEntityId)}"`,
      code: 'FAUCET_INVALID_USER_ENTITY_ID',
    });
  }
  if (requestedHubEntityId && !isEntityId32(requestedHubEntityId)) {
    return fail(input.headers, 400, {
      error: `Invalid hubEntityId: expected bytes32 hex, got "${String(requestedHubEntityId)}"`,
      code: 'FAUCET_INVALID_HUB_ENTITY_ID',
    });
  }
  const tokenId = Number(body['tokenId'] ?? 1);
  if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
    return fail(input.headers, 400, {
      error: `Invalid tokenId: expected positive safe integer, got "${String(body['tokenId'])}"`,
      code: 'FAUCET_INVALID_TOKEN_ID',
    });
  }
  const normalizedUserEntityId = String(userEntityId).toLowerCase();
  const normalizedUserRuntimeId = resolveUserRuntimeId(input.env, normalizedUserEntityId, body['userRuntimeId']);
  if (!normalizedUserRuntimeId) {
    return fail(input.headers, 400, {
      success: false,
      code: 'FAUCET_RUNTIME_REQUIRED',
      error: 'Missing userRuntimeId',
      extra: { message: 'Runtime is offline or not initialized yet. Re-open runtime and retry faucet.' },
    });
  }
  // Operator and hub callers skip the public policy pre-check; a malformed
  // amount reached parseUnits and surfaced as a 500.
  const rawAmount = body['amount'] ?? '100';
  const amountWei = parsePositiveDecimalUnits(rawAmount, getTokenInfo(tokenId).decimals);
  if (amountWei === null) {
    return fail(input.headers, 400, {
      error: 'Invalid amount: expected a positive decimal within the token precision',
      code: 'FAUCET_AMOUNT_INVALID',
    });
  }
  return {
    ok: true,
    value: {
      requestId: `offchain_${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`}`,
      userEntityId: normalizedUserEntityId,
      userRuntimeId: normalizedUserRuntimeId,
      requestedHubId: typeof requestedHubEntityId === 'string' ? requestedHubEntityId.toLowerCase() : '',
      tokenId,
      amount: String(rawAmount).trim(),
      amountWei,
    },
  };
};

const resolveFaucetHub = (
  input: OffchainFaucetHandlerInput & { env: RuntimeReplica },
  request: FaucetRequest,
): FaucetPhase<FaucetHub> => {
  const activeHubEntityIds = input.relayStore.activeHubEntityIds.filter(Boolean);
  if (!request.requestedHubId) {
    return fail(input.headers, 400, {
      error: 'Missing hubEntityId for offchain faucet',
      code: 'FAUCET_HUB_REQUIRED',
      extra: { knownHubEntityIds: activeHubEntityIds },
    });
  }
  const selectedEntityId = activeHubEntityIds.find(
    entityId => entityId.toLowerCase() === request.requestedHubId,
  );
  if (!selectedEntityId) {
    return fail(input.headers, 404, {
      error: `Requested hub not found: ${request.requestedHubId}`,
      code: 'FAUCET_REQUESTED_HUB_NOT_FOUND',
      extra: {
        requestedHubEntityId: request.requestedHubId,
        knownHubEntityIds: activeHubEntityIds,
      },
    });
  }
  if (!getEntityReplicaById(input.env, selectedEntityId)) {
    return fail(input.headers, 503, {
      error: 'Faucet hub is not ready yet',
      code: 'FAUCET_HUB_NOT_READY',
      extra: { hubEntityId: selectedEntityId },
    });
  }
  try {
    return {
      ok: true,
      value: {
        entityId: selectedEntityId,
        signerId: resolveEntityProposerId(input.env, selectedEntityId, 'faucet-offchain'),
      },
    };
  } catch (error) {
    return fail(input.headers, 503, {
      error: 'Faucet hub signer is unavailable',
      code: 'FAUCET_HUB_SIGNER_UNAVAILABLE',
      extra: { hubEntityId: selectedEntityId, details: getErrorMessage(error) },
    });
  }
};

const admitFaucetAccount = (
  input: OffchainFaucetHandlerInput & { env: RuntimeReplica },
  request: FaucetRequest,
  hub: FaucetHub,
): FaucetPhase<FaucetAccountAdmission> => {
  const account = getAccountReplica(input.env, hub.entityId, request.userEntityId);
  const knownHubIds = input.relayStore.activeHubEntityIds;
  const accountPresence = knownHubIds.map(hubEntityId => ({
    hubEntityId,
    hasAccount: hasAccount(input.env, hubEntityId, request.userEntityId),
  }));
  // Faucet is an enqueue endpoint, not a settlement oracle. It never repairs
  // bilateral state or waits for the peer replica inside the HTTP request.
  if (!account && !hasAccount(input.env, hub.entityId, request.userEntityId)) {
    pushDebugEvent(input.relayStore, {
      event: 'error',
      status: 'rejected',
      reason: 'FAUCET_ACCOUNT_NOT_OPEN',
      details: {
        requestId: request.requestId,
        hubEntityId: hub.entityId,
        userEntityId: request.userEntityId,
        requestedHubEntityId: request.requestedHubId,
        accountPresence,
      },
    });
    return fail(input.headers, 409, {
      success: false,
      error: 'No bilateral account with selected hub. Open account first, then retry faucet.',
      code: 'FAUCET_ACCOUNT_NOT_OPEN',
      extra: {
        requestId: request.requestId,
        hubEntityId: hub.entityId,
        userEntityId: request.userEntityId,
        requestedHubEntityId: request.requestedHubId,
        accountPresence,
      },
    });
  }
  const accountState = describeOffchainFaucetAccountState(account);
  if (!accountState.settledCapacitySnapshot) {
    pushDebugEvent(input.relayStore, {
      event: 'debug_event',
      status: 'queued',
      reason: 'FAUCET_ACCOUNT_HAS_PENDING_SETUP',
      details: {
        requestId: request.requestId,
        hubEntityId: hub.entityId,
        userEntityId: request.userEntityId,
        requestedHubEntityId: request.requestedHubId,
        accountState,
      },
    });
  }
  const amountWei = request.amountWei;
  const currentOutCapacity = getEntityOutCapacity(account?.state ?? null, hub.entityId, request.tokenId);
  if (shouldRejectOffchainFaucetForSettledCapacity({
    account,
    senderOutCapacity: currentOutCapacity,
    amount: amountWei,
  })) {
    return fail(input.headers, 409, {
      success: false,
      error: 'The receiving Account cannot hold this faucet payment: raise the credit limit you extend to this hub, then retry. The faucet never changes credit limits.',
      code: 'FAUCET_INSUFFICIENT_OUT_CAPACITY',
      extra: {
        requestId: request.requestId,
        hubEntityId: hub.entityId,
        userEntityId: request.userEntityId,
        tokenId: request.tokenId,
        requiredAmount: amountWei.toString(),
        senderOutCapacity: currentOutCapacity.toString(),
        accountState,
      },
    });
  }
  return { ok: true, value: { accountState, amountWei, currentOutCapacity } };
};

const buildFaucetRuntimeInput = (
  env: RuntimeReplica,
  request: FaucetRequest,
  hub: FaucetHub,
  amountWei: bigint,
): RuntimeInput => {
  const policy = getEntityReplicaById(env, hub.entityId)?.state?.hubRebalanceConfig;
  const description = encodeRebalancePolicyMemo('faucet-offchain', {
    policyVersion:
      Number.isFinite(Number(policy?.policyVersion)) && Number(policy?.policyVersion) > 0
        ? Number(policy?.policyVersion)
        : 1,
    baseFee: getDefaultRebalanceBaseFeeForToken(asTokenId(request.tokenId)),
    liquidityFeeBps: policy?.rebalanceLiquidityFeeBps ?? 1n,
    gasFee: 0n,
  });
  const entityTxs: EntityTx[] = [{
    type: 'directPayment',
    data: {
      targetEntityId: request.userEntityId,
      tokenId: request.tokenId,
      amount: amountWei,
      route: [hub.entityId, request.userEntityId],
      deliveryMode: 'direct',
      description,
    },
  }];
  return {
    runtimeTxs: [],
    entityInputs: [{ entityId: hub.entityId, signerId: hub.signerId, entityTxs }],
  };
};

const enqueueFaucetPayment = (
  input: OffchainFaucetHandlerInput & { env: RuntimeReplica },
  runtimeInput: RuntimeInput,
): FaucetPhase<void> => {
  try {
    input.validateRuntimeInputAdmission(input.env, runtimeInput);
    input.enqueueRuntimeInput(input.env, runtimeInput);
    return { ok: true, value: undefined };
  } catch (error) {
    return fail(input.headers, 503, {
      error: 'Failed to admit faucet payment into runtime',
      code: 'FAUCET_PAYMENT_ADMISSION_FAILED',
      extra: { details: getErrorMessage(error) },
    });
  }
};

const successResponse = (
  input: OffchainFaucetHandlerInput,
  request: FaucetRequest,
  hub: FaucetHub,
  admission: FaucetAccountAdmission,
  requestStartedAt: number,
): Response => {
  const serverDurationMs = getPerfMs() - requestStartedAt;
  faucetLog.info('offchain.accepted', { requestId: request.requestId, durationMs: serverDurationMs });
  return new Response(safeStringify({
    success: true,
    type: 'offchain',
    status: 'queued',
    requestId: request.requestId,
    amount: request.amount,
    tokenId: request.tokenId,
    from: `${hub.entityId.slice(0, 16)}...`,
    to: `${request.userEntityId.slice(0, 16)}...`,
    accountReady: admission.accountState.settledCapacitySnapshot,
    accountState: admission.accountState,
    senderOutCapacity: admission.currentOutCapacity.toString(),
    serverDurationMs,
  }), { headers: input.headers });
};

export const handleOffchainFaucet = async (
  input: OffchainFaucetHandlerInput,
): Promise<Response> => {
  const requestStartedAt = getPerfMs();
  try {
    if (!input.env) {
      return fail(input.headers, 503, {
        code: 'FAUCET_RUNTIME_NOT_INITIALIZED',
        error: 'Runtime not initialized',
      }).response;
    }
    const initializedInput = { ...input, env: input.env };
    const parsed = await parseFaucetRequest(initializedInput);
    if (!parsed.ok) return parsed.response;
    const request = parsed.value;
    faucetLog.info('offchain.request', {
      requestId: request.requestId,
      user: shortId(request.userEntityId, 8),
      runtime: shortId(request.userRuntimeId, 10),
    });
    return await withRuntimeCommittedRead(initializedInput.env, () => {
      const hub = resolveFaucetHub(initializedInput, request);
      if (!hub.ok) return hub.response;
      const account = admitFaucetAccount(initializedInput, request, hub.value);
      if (!account.ok) return account.response;
      const runtimeInput = buildFaucetRuntimeInput(
        initializedInput.env,
        request,
        hub.value,
        account.value.amountWei,
      );
      const queued = enqueueFaucetPayment(
        initializedInput,
        runtimeInput,
      );
      if (!queued.ok) return queued.response;
      return successResponse(
        input,
        request,
        hub.value,
        account.value,
        requestStartedAt,
      );
    });
  } catch (error: unknown) {
    const message = getErrorMessage(error, 'Unknown faucet error');
    faucetLog.error('offchain.error', { error: message });
    const unavailable =
      message.includes('SIGNER_RESOLUTION_FAILED') || message.includes('RUNTIME_REPLICA_NOT_FOUND');
    return fail(input.headers, unavailable ? 503 : 500, {
      code: unavailable ? 'FAUCET_RUNTIME_UNAVAILABLE' : 'FAUCET_UNHANDLED_ERROR',
      error: message,
    }).response;
  }
};
