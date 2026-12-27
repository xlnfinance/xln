import type { RuntimeReplica } from '../../../../runtime/types';
import { summarizeLendingState } from '../../../../books/lend/state';
import { safeStringify } from '../../../../protocol/serialization';
import { isTokenId } from '../../../../protocol/units';
import { getWallClockMs } from '../../../../support/time';
import { isEntityId32 } from '../utils';
import { getEntityReplicaById } from './lookup';

const parseTokenId = (value: string | null): number | null => {
  if (value === null || !/^[1-9]\d*$/.test(value)) return null;
  const tokenId = Number(value);
  return isTokenId(tokenId) && tokenId > 0 ? tokenId : null;
};

const bigintFieldsToStrings = <T>(value: T): unknown => {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(bigintFieldsToStrings);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = bigintFieldsToStrings(entry);
  return out;
};

export const handleLendingStateRequest = async (input: {
  req: Request;
  env: RuntimeReplica | null;
  headers: HeadersInit;
  activeHubEntityIds: string[];
}): Promise<Response> => {
  const { req, env, headers } = input;
  if (!env) return new Response(safeStringify({ success: false, error: 'Runtime not initialized' }), { status: 503, headers });
  const url = new URL(req.url);
  const hubEntityId = String(url.searchParams.get('hubEntityId') || '').trim().toLowerCase();
  if (!isEntityId32(hubEntityId)) {
    return new Response(safeStringify({ success: false, error: 'Invalid hubEntityId' }), { status: 400, headers });
  }
  const allowed = new Set(input.activeHubEntityIds.map(value => value.toLowerCase()));
  const replica = getEntityReplicaById(env, hubEntityId);
  if (!replica || (allowed.size > 0 && !allowed.has(hubEntityId))) {
    return new Response(safeStringify({ success: false, error: 'Requested hub is not available', hubEntityId }), { status: 404, headers });
  }
  const tokenId = url.searchParams.has('tokenId') ? parseTokenId(url.searchParams.get('tokenId')) : undefined;
  if (tokenId === null) {
    return new Response(safeStringify({ success: false, error: 'Invalid tokenId' }), { status: 400, headers });
  }
  const userEntityId = String(url.searchParams.get('userEntityId') || '').trim().toLowerCase();
  if (userEntityId && !isEntityId32(userEntityId)) {
    return new Response(safeStringify({ success: false, error: 'Invalid userEntityId' }), { status: 400, headers });
  }
  const requestId = url.searchParams.get('requestId');
  if (requestId !== null && (!userEntityId || !/^borrow-[0-9a-f]{16}$/.test(requestId))) {
    return new Response(safeStringify({ success: false, error: 'Invalid borrower request' }), { status: 400, headers });
  }
  const summary = summarizeLendingState(replica.state, {
    ...(userEntityId ? { userEntityId } : {}),
    ...(tokenId !== undefined ? { tokenId } : {}),
    ...(requestId !== null ? { requestId } : {}),
  });
  return new Response(safeStringify({
    success: true,
    hubEntityId,
    requestId,
    // A device with a slow clock asks for a loan that has already expired here.
    now: getWallClockMs(),
    ...bigintFieldsToStrings(summary) as Record<string, unknown>,
  }), { headers });
};
