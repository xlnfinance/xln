import { equalSecret, readBearer } from '../hub/operator-access';

export const ORCHESTRATOR_RESET_CONFIRMATION = 'RESET_MESH_STATE';

export type OrchestratorResetGuardConfig = {
  resetAllowed: boolean;
  operatorAuthorized: boolean;
  bindHost: string;
  resetToken?: string;
};

export type OrchestratorResetBody = {
  confirm?: unknown;
  requireMarketMaker?: unknown;
  enableMarketMaker?: unknown;
  requireCustody?: unknown;
  enableCustody?: unknown;
};

export class OrchestratorResetRejectedError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(code: string, status: number) {
    super(code);
    this.name = 'OrchestratorResetRejectedError';
    this.code = code;
    this.status = status;
  }
}

const normalizeHostName = (host: unknown): string => {
  if (typeof host !== 'string') return '';
  const raw = host.trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx <= 1) return '';
    return raw.slice(1, closeIdx);
  }
  const firstColon = raw.indexOf(':');
  const lastColon = raw.lastIndexOf(':');
  if (firstColon !== -1 && firstColon !== lastColon) {
    // Unbracketed IPv6 literal (e.g. '::1')
    return raw;
  }
  return firstColon === -1 ? raw : raw.slice(0, firstColon);
};

const isLoopbackBindHost = (host: string): boolean => {
  const normalized = normalizeHostName(host);
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
};

const hasResetConfirmation = (request: Request, body: OrchestratorResetBody | null): boolean => {
  if (body?.confirm === ORCHESTRATOR_RESET_CONFIRMATION) return true;
  return request.headers.get('x-xln-reset-confirm') === ORCHESTRATOR_RESET_CONFIRMATION;
};

const hasResetToken = (request: Request, expectedToken: string): boolean => {
  const token = request.headers.get('x-xln-reset-token') || readBearer(request);
  return equalSecret(token, expectedToken);
};

export const assertOrchestratorResetAllowed = (
  request: Request,
  body: OrchestratorResetBody | null,
  config: OrchestratorResetGuardConfig,
): void => {
  if (!config || typeof config !== 'object') {
    throw new OrchestratorResetRejectedError('RESET_OPERATOR_AUTH_REQUIRED', 403);
  }
  if (config.operatorAuthorized !== true) {
    throw new OrchestratorResetRejectedError('RESET_OPERATOR_AUTH_REQUIRED', 403);
  }
  if (config.resetAllowed !== true) {
    throw new OrchestratorResetRejectedError('RESET_DISABLED', 403);
  }

  if (!hasResetConfirmation(request, body)) {
    throw new OrchestratorResetRejectedError('RESET_CONFIRMATION_REQUIRED', 428);
  }

  if (config.resetToken !== undefined && typeof config.resetToken !== 'string') {
    throw new OrchestratorResetRejectedError('RESET_TOKEN_INVALID', 401);
  }
  const expectedToken = typeof config.resetToken === 'string' ? config.resetToken.trim() : '';
  if (expectedToken) {
    if (!hasResetToken(request, expectedToken)) {
      throw new OrchestratorResetRejectedError('RESET_TOKEN_INVALID', 401);
    }
    return;
  }

  if (!isLoopbackBindHost(config.bindHost)) {
    throw new OrchestratorResetRejectedError('RESET_TOKEN_REQUIRED_FOR_PUBLIC_BIND', 403);
  }
};
