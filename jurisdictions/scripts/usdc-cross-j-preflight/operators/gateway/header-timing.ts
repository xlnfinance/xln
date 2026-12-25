import { safeStringify } from '../../../../../core/protocol/serialization';
import type { createHeaderReadQueue } from '../header-read-queue';

const traceHeaderTiming = process.env['POC_HEADER_BATCH_TIMING'] === '1';
let headerBatchSequence = 0;
export const beginHeaderTiming = (
  calls: { method: string; id: unknown }[],
  chainId: number,
  rpc: string,
  lane: { queue: ReturnType<typeof createHeaderReadQueue> },
  signal: AbortSignal,
) => {
  if (!traceHeaderTiming || !calls.length) return;
  const indexed = calls.some(call => call.method === 'eth_getLogs');
  if (!indexed && !calls.every(call => call.method === 'eth_getBlockByNumber')) return;
  const id = ++headerBatchSequence;
  const startedAt = performance.now();
  const { active, waiting } = lane.queue.size();
  const meta = {
    id,
    chainId,
    indexed,
    rpcHost: new URL(rpc).host,
    items: calls.length,
    positionIds: calls.every((call, index) => call.id === index + 1),
    activeAtArrival: active,
    waitingAtArrival: waiting,
  };
  const mark = (phase: string, failure?: string) => {
    const now = performance.now();
    const event = { ...meta, phase, atMs: Math.round(now), elapsedMs: Math.round(now - startedAt), failure };
    process.stderr.write(`USDC_PREFLIGHT_HEADER_TIMING:${safeStringify(event)}\n`);
  };
  const abort = () => mark('client-abort');
  mark('queued');
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  const finish = () => {
    signal.removeEventListener('abort', abort);
    mark('finished');
  };
  return { mark, finish };
};
