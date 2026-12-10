import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/;

export const operatorPreflightResponse = (
  request: Request,
  url: URL,
  operatorAuthorized: boolean,
): Response | null => {
  if (!request || typeof request !== 'object' || typeof request.method !== 'string') {
    return new Response(safeStringify({ error: 'Operator access required' }), {
      status: 403,
      headers: ORCHESTRATOR_JSON_HEADERS,
    });
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: ORCHESTRATOR_JSON_HEADERS });
  }
  if (!requiresLocalNodeOperator(url) || operatorAuthorized === true) return null;
  return new Response(safeStringify({ error: 'Operator access required' }), {
    status: 403,
    headers: ORCHESTRATOR_JSON_HEADERS,
  });
};

export const readBearer = (request: Request): string => {
  if (!request || typeof request !== 'object' || !request.headers || typeof request.headers.get !== 'function') {
    return '';
  }
  const raw = request.headers.get('authorization');
  if (typeof raw !== 'string') return '';
  const match = raw.trim().match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim() ?? '';
  if (!token || CONTROL_OR_WHITESPACE_RE.test(token)) return '';
  return token;
};

/** Constant-time for equal lengths; secret comparisons never short-circuit on content. */
export const equalSecret = (left: string, right: string): boolean => {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length === 0 || right.length === 0) {
    return false;
  }
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

const readVerifiedTokenFile = (path: string): string => {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_FILE_INVALID');
  }
  const existing = readFileSync(path, 'utf8').trim();
  if (existing.length < 32 || CONTROL_OR_WHITESPACE_RE.test(existing)) {
    throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_FILE_INVALID');
  }
  chmodSync(path, 0o600);
  return existing;
};

export const loadOrCreateOperatorToken = (path: string, configuredToken?: string): string => {
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_PATH_INVALID');
  }
  if (configuredToken !== undefined) {
    if (typeof configuredToken !== 'string') {
      throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_INVALID');
    }
    const configured = configuredToken.trim();
    if (configured) {
      if (configured.length < 32 || CONTROL_OR_WHITESPACE_RE.test(configured)) {
        throw new Error('ORCHESTRATOR_OPERATOR_TOKEN_TOO_SHORT');
      }
      return configured;
    }
  }
  try {
    return readVerifiedTokenFile(path);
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
    return readVerifiedTokenFile(path);
  }
};

export const isOperatorRequest = (
  request: Request,
  peerAddress: string | null | undefined,
  operatorToken: string,
): boolean => {
  if (!request || typeof request !== 'object') return false;
  if (isLocalOperatorRequest(request, peerAddress)) return true;
  if (typeof operatorToken !== 'string' || operatorToken.trim().length === 0) return false;
  return equalSecret(readBearer(request), operatorToken);
};
