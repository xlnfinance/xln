const buildHtlcReceivedTimingFields = (startedAtMs: number | undefined, receivedAtMs: number) => {
  if (
    typeof startedAtMs !== 'number' ||
    !Number.isFinite(startedAtMs) ||
    typeof receivedAtMs !== 'number' ||
    !Number.isFinite(receivedAtMs)
  ) {
    return { receivedAtMs };
  }
  const elapsedMs = Math.max(1, receivedAtMs - startedAtMs);
  return {
    startedAtMs,
    receivedAtMs,
    elapsedMs,
  };
};

const buildHtlcFinalizedTimingFields = (startedAtMs: number | undefined, finalizedAtMs: number) => {
  if (
    typeof startedAtMs !== 'number' ||
    !Number.isFinite(startedAtMs) ||
    typeof finalizedAtMs !== 'number' ||
    !Number.isFinite(finalizedAtMs)
  ) {
    return { finalizedAtMs };
  }
  const elapsedMs = Math.max(1, finalizedAtMs - startedAtMs);
  return {
    startedAtMs,
    finalizedAtMs,
    elapsedMs,
    finalizedInMs: elapsedMs,
  };
};

type CommonHtlcEventArgs = {
  entityId: string;
  fromEntity?: string;
  toEntity?: string;
  hashlock: string;
  lockId?: string;
  amount?: bigint;
  tokenId?: number;
  jurisdictionId?: string;
  description?: string;
  startedAtMs?: number;
};

export const buildHtlcReceivedEventPayload = (
  args: CommonHtlcEventArgs & { receivedAtMs: number },
): Record<string, unknown> => ({
  entityId: args.entityId,
  ...(args.fromEntity ? { fromEntity: args.fromEntity } : {}),
  ...(args.toEntity ? { toEntity: args.toEntity } : {}),
  hashlock: args.hashlock,
  ...(args.lockId ? { lockId: args.lockId } : {}),
  ...(args.amount !== undefined && args.amount !== null ? { amount: args.amount.toString() } : {}),
  ...(typeof args.tokenId === 'number' && Number.isFinite(args.tokenId) ? { tokenId: args.tokenId } : {}),
  ...(args.jurisdictionId ? { jurisdictionId: args.jurisdictionId } : {}),
  ...(args.description ? { description: args.description } : {}),
  ...buildHtlcReceivedTimingFields(args.startedAtMs, args.receivedAtMs),
});

export const buildHtlcFinalizedEventPayload = (
  args: CommonHtlcEventArgs & { finalizedAtMs: number; secret?: string },
): Record<string, unknown> => ({
  entityId: args.entityId,
  ...(args.fromEntity ? { fromEntity: args.fromEntity } : {}),
  ...(args.toEntity ? { toEntity: args.toEntity } : {}),
  hashlock: args.hashlock,
  ...(args.secret ? { secret: args.secret } : {}),
  ...(args.lockId ? { lockId: args.lockId } : {}),
  ...(args.amount !== undefined && args.amount !== null ? { amount: args.amount.toString() } : {}),
  ...(typeof args.tokenId === 'number' && Number.isFinite(args.tokenId) ? { tokenId: args.tokenId } : {}),
  ...(args.jurisdictionId ? { jurisdictionId: args.jurisdictionId } : {}),
  ...(args.description ? { description: args.description } : {}),
  ...buildHtlcFinalizedTimingFields(args.startedAtMs, args.finalizedAtMs),
});
