type HtlcEventArgs = {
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

const commonPayload = (args: HtlcEventArgs & { secret?: string }): Record<string, unknown> => ({
  entityId: args.entityId,
  ...(args.fromEntity ? { fromEntity: args.fromEntity } : {}),
  ...(args.toEntity ? { toEntity: args.toEntity } : {}),
  hashlock: args.hashlock,
  ...(args.secret ? { secret: args.secret } : {}),
  ...(args.lockId ? { lockId: args.lockId } : {}),
  ...(args.amount !== undefined ? { amount: args.amount.toString() } : {}),
  ...(args.tokenId !== undefined ? { tokenId: args.tokenId } : {}),
  ...(args.jurisdictionId ? { jurisdictionId: args.jurisdictionId } : {}),
  ...(args.description ? { description: args.description } : {}),
  ...(args.startedAtMs ? { startedAtMs: args.startedAtMs } : {}),
});

export const buildHtlcReceivedEventPayload = (
  { receivedAtMs, ...args }: HtlcEventArgs & { receivedAtMs: number },
): Record<string, unknown> => ({
  ...commonPayload(args),
  receivedAtMs,
  ...(args.startedAtMs ? { elapsedMs: Math.max(1, receivedAtMs - args.startedAtMs) } : {}),
});

export const buildHtlcFinalizedEventPayload = (
  { finalizedAtMs, ...args }: HtlcEventArgs & { finalizedAtMs: number; secret?: string },
): Record<string, unknown> => {
  const elapsedMs = args.startedAtMs ? Math.max(1, finalizedAtMs - args.startedAtMs) : undefined;
  return {
    ...commonPayload(args),
    finalizedAtMs,
    ...(elapsedMs === undefined ? {} : { elapsedMs, finalizedInMs: elapsedMs }),
  };
};
