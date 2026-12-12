import { decodeBase58 } from 'ethers';

export type Rpc = (method: string, params?: unknown[]) => Promise<unknown>;
export type Chain = 'BTC' | 'SOL';
export const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('EXPECTED_OBJECT');
  return value as Record<string, unknown>;
}
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw Error('EXPECTED_LIST');
  return value;
}
export function position(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('INVALID_POSITION');
  return value;
}
export function field(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw Error('INVALID_FIELD');
  return value;
}
export function base58(value: unknown, bytes: 32 | 64): string {
  const text = field(value, /^[1-9A-HJ-NP-Za-km-z]{32,88}$/);
  const n = decodeBase58(text);
  const length = text.match(/^1*/)?.[0].length ?? 0;
  if (length + (n ? Math.ceil(n.toString(16).length / 2) : 0) !== bytes) throw Error('INVALID_BASE58_LENGTH');
  return text;
}
export const hash = (value: unknown) => field(value, /^[a-f0-9]{64}$/);
export function chain(value: unknown): Chain {
  if (value !== 'BTC' && value !== 'SOL') throw Error('UNSUPPORTED_NETWORK');
  return value;
}

// Keep original numeric tokens for Bitcoin values and u64 balances larger than JS safe integers.
export function rpcJson(text: string): unknown {
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || (key !== 'value' && Number.isSafeInteger(value))) return value;
    if (!context?.source) throw Error('LOSSLESS_JSON_REQUIRED');
    return context.source;
  });
}

export function jsonRpc(url: string, authorization?: string): Rpc {
  let sequence = 0;
  return async (method, params = []) => {
    const id = ++sequence;
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!response.ok) throw Error('RPC_HTTP_ERROR');
    const reply = object(rpcJson(await response.text()));
    if (reply['error'] || reply['id'] !== id || !('result' in reply)) throw Error('RPC_FAILED_' + method);
    return reply['result'];
  };
}
