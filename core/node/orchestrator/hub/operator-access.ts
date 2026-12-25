import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLocalOperatorRequest } from '../../api/server/health/redaction';
import { requiresLocalNodeOperator } from '../../api/server/control/node-http-access';
import { safeStringify } from '../../../protocol/serialization';

export const ORCHESTRATOR_JSON_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Allow-Headers': '*',
  'Content-Type': 'application/json',
};

export const operatorPreflightResponse = (
  request: Request,
  url: URL,
  operatorAuthorized: boolean,
): Response | null => {
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: ORCHESTRATOR_JSON_HEADERS });
  }
  if (!requiresLocalNodeOperator(url) || operatorAuthorized) return null;
  return new Response(safeStringify({ error: 'Operator access required' }), {
    status: 403,
    headers: ORCHESTRATOR_JSON_HEADERS,
  });
};

export const readBearer = (request: Request): string => {
  const match = String(request.headers.get('authorization') || '').trim().match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? '';
};

/** Constant-time for equal lengths; secret comparisons never short-circuit on content. */
export const equalSecret = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

export const loadOrCreateOperatorToken = (path: string, configuredToken?: string): string => {
  const configured = String(configuredToken || '').trim();
  if (configured) {
    if (configured.length < 32) throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_TOO_SHORT');
    return configured;
  }
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length < 32) throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_FILE_INVALID');
    chmodSync(path, 0o600);
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const generated = randomBytes(32).toString('hex');
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, `${generated}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length < 32) throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_FILE_INVALID');
    chmodSync(path, 0o600);
    return existing;
  }
};

export const resolveOperatorAuthSource = (
  request: Request,
  peerAddress: string | null | undefined,
  operatorToken: string,
): 'loopback' | 'bearer' | 'none' =>
  isLocalOperatorRequest(request, peerAddress)
    ? 'loopback'
    : equalSecret(readBearer(request), operatorToken)
      ? 'bearer'
      : 'none';

export const isOperatorRequest = (
  request: Request,
  peerAddress: string | null | undefined,
  operatorToken: string,
): boolean => resolveOperatorAuthSource(request, peerAddress, operatorToken) !== 'none';
