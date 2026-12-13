import { safeStringify } from '../../../protocol/serialization';
import { isRecord } from '../../../support/boundary-guards';
import {
  assertOrchestratorResetAllowed,
  ORCHESTRATOR_RESET_CONFIRMATION,
  OrchestratorResetRejectedError,
  type OrchestratorResetBody,
} from './reset-guard';
import type { AggregatedHealth } from '../orchestrator-types';

export type ResetHttpDeps = {
  resetAllowed: boolean;
  bindHost: string;
  resetToken: string;
  mmEnabled: boolean;
  custodyEnabled: boolean;
  ensureResetWithOptions: (options: {
    enableMarketMaker: boolean;
    enableCustody: boolean;
  }) => Promise<unknown>;
  pollAllHubHealth: () => Promise<void>;
  pollMarketMakerHealth: () => Promise<void>;
  buildAggregatedHealthResponse: () => Promise<AggregatedHealth>;
  serializeError: (error: unknown) => string;
};

// An empty body is a valid reset (the confirmation may come in a header). A
// body that is present but not a JSON object must never run a destructive
// reset with default options.
const readResetBody = async (request: Request): Promise<OrchestratorResetBody | null> => {
  const text = await request.text();
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OrchestratorResetRejectedError('RESET_BODY_INVALID', 400);
  }
  if (!isRecord(parsed)) {
    throw new OrchestratorResetRejectedError('RESET_BODY_INVALID', 400);
  }
  return {
    ...(Object.hasOwn(parsed, 'confirm') ? { confirm: parsed['confirm'] } : {}),
    ...(Object.hasOwn(parsed, 'requireMarketMaker') ? { requireMarketMaker: parsed['requireMarketMaker'] } : {}),
    ...(Object.hasOwn(parsed, 'enableMarketMaker') ? { enableMarketMaker: parsed['enableMarketMaker'] } : {}),
    ...(Object.hasOwn(parsed, 'requireCustody') ? { requireCustody: parsed['requireCustody'] } : {}),
    ...(Object.hasOwn(parsed, 'enableCustody') ? { enableCustody: parsed['enableCustody'] } : {}),
  };
};

export const handleResetHttpRequest = async (
  request: Request,
  pathname: string,
  operatorAuthorized: boolean,
  headers: Record<string, string>,
  deps: ResetHttpDeps,
): Promise<Response | null> => {
  if (pathname !== '/api/reset' || request.method !== 'POST') return null;
  try {
    const body = await readResetBody(request);
    assertOrchestratorResetAllowed(request, body, {
      resetAllowed: deps.resetAllowed,
      operatorAuthorized,
      bindHost: deps.bindHost,
      resetToken: deps.resetToken,
    });
    for (const key of ['enableMarketMaker', 'requireMarketMaker', 'enableCustody', 'requireCustody'] as const) {
      if (body && Object.hasOwn(body, key) && typeof body[key] !== 'boolean') {
        throw new OrchestratorResetRejectedError('RESET_BODY_INVALID', 400);
      }
    }
    const requestedMarketMaker =
      body?.enableMarketMaker ?? body?.requireMarketMaker;
    const enableMarketMaker =
      typeof requestedMarketMaker === 'boolean'
        ? requestedMarketMaker
        : deps.mmEnabled;
    const requestedCustody = body?.enableCustody ?? body?.requireCustody;
    const enableCustody =
      typeof requestedCustody === 'boolean'
        ? requestedCustody
        : deps.custodyEnabled;
    await deps.ensureResetWithOptions({ enableMarketMaker, enableCustody });
    await deps.pollAllHubHealth();
    if (enableMarketMaker) await deps.pollMarketMakerHealth();
    return new Response(
      safeStringify(await deps.buildAggregatedHealthResponse()),
      { headers },
    );
  } catch (error) {
    if (error instanceof OrchestratorResetRejectedError) {
      return new Response(
        safeStringify({
          error: error.code,
          ...(error.code === 'RESET_CONFIRMATION_REQUIRED'
            ? { requiredConfirmation: ORCHESTRATOR_RESET_CONFIRMATION }
            : {}),
        }),
        { status: error.status, headers },
      );
    }
    let health: AggregatedHealth | null = null;
    let healthError: string | null = null;
    try {
      health = await deps.buildAggregatedHealthResponse();
    } catch (healthBuildError) {
      healthError = deps.serializeError(healthBuildError);
    }
    return new Response(
      safeStringify({
        error: deps.serializeError(error),
        ...(health ? { health } : {}),
        ...(healthError ? { healthError } : {}),
      }),
      { status: 500, headers },
    );
  }
};
