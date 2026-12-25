import { RpcReadHttpError } from '../../../../core/jurisdiction/adapter/rpc-utils';
import { isPreflightRead, type PreflightProvider } from '../provider';
import { setTimeout } from 'node:timers/promises';
import { HeaderReadCancelled, requireLiveHeaderClient } from './header-read-queue';

export const waitForReadDelay = async (delayMs: number, signal: AbortSignal): Promise<void> => {
  try {
    await setTimeout(Math.ceil(delayMs), undefined, { signal });
  } catch (error) {
    if (signal.aborted) throw new HeaderReadCancelled();
    throw error;
  }
};

export const createReadPacer = () => {
  const nextByEndpoint = new Map<string, number>();
  return async (endpoint: string, intervalMs: number, signal: AbortSignal): Promise<void> => {
    for (;;) {
      requireLiveHeaderClient(signal);
      const now = performance.now();
      const delay = (nextByEndpoint.get(endpoint) ?? 0) - now;
      if (delay <= 0) {
        nextByEndpoint.set(endpoint, now + intervalMs);
        return;
      }
      await waitForReadDelay(delay, signal);
    }
  };
};

// Both networks can share the same upstream quota. Independent nonce, gas
// and balance requests previously left in the same millisecond. Only a
// transport-level refusal of an allowlisted read may be dispatched again.
export const retryThrottledRead = (method: string, error: unknown): boolean =>
  isPreflightRead(method) && error instanceof RpcReadHttpError && error.status === 429;

export const readPacedState = async (
  reader: PreflightProvider,
  method: string,
  params: unknown[],
  chainId: number,
  signal: AbortSignal,
  pace: ReturnType<typeof createReadPacer>,
): Promise<unknown> => {
  if (!isPreflightRead(method)) throw new Error('USDC_PREFLIGHT_READ_ONLY');
  for (let attempt = 0; ; attempt++) {
    await pace('shared-state', 85, signal);
    try {
      return await reader.readForRequest(method, params, chainId, signal);
    } catch (error) {
      if (attempt || signal.aborted || !retryThrottledRead(method, error)) throw error;
      process.stderr.write(`USDC_PREFLIGHT_READ_THROTTLED:${chainId}:${method}\n`);
      await waitForReadDelay(1_000, signal);
    }
  }
};
