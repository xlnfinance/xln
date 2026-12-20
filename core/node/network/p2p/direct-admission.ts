import { consumeToken, createTokenBucket } from '../../api/runtime-adapter/security/rate-limit';

// One common allowance, plus capacity that only verified Account peers can use.
// Pending counts bound retained buffers even while async handlers stall. Rate
// limits bound work when handlers complete synchronously.
export const createFrameBudget = (maxPending: number, maxBytes: number, rate: number, bytesPerSecond: number) => {
  const frames = createTokenBucket(rate, rate);
  const bytes = createTokenBucket(maxBytes, bytesPerSecond);
  let pending = 0;
  let pendingBytes = 0;
  return {
    take(size: number): boolean {
      if (pending >= maxPending || pendingBytes + size > maxBytes || !consumeToken(frames)) return false;
      if (!consumeToken(bytes, size)) {
        frames.tokens++;
        return false;
      }
      pending++;
      pendingBytes += size;
      return true;
    },
    release(size: number): void {
      pending--;
      pendingBytes -= size;
    },
  };
};

const MiB = 1024 * 1024;

export const createDirectAdmission = (maxPayload: number, hasAccount: (id: string) => boolean) => {
  const hello = createFrameBudget(8_192, 32 * MiB, 8_192, 16 * MiB);
  const shared = createFrameBudget(16_384, Math.max(256 * MiB, maxPayload), 32_768, 128 * MiB);
  const reserve = createFrameBudget(4_096, 64 * MiB, 8_192, 32 * MiB);
  return (peer: string | null, size: number) => {
    if (!peer) return hello.take(size) ? hello : null;
    if (shared.take(size)) return shared;
    return hasAccount(peer) && reserve.take(size) ? reserve : null;
  };
};
