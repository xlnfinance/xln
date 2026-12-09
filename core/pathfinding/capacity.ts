/** Read already-canonical BigInt capacities from a parsed gossip profile. */

const MAX_TOKEN_ID = 0xffff;

type TokenCapacityLike = {
  inCapacity: bigint;
  outCapacity: bigint;
} | null | undefined;

type TokenCapContainer =
  | Map<number | string, TokenCapacityLike>
  | Record<string | number, TokenCapacityLike>
  | null
  | undefined;

const isValidTokenId = (tokenId: unknown): tokenId is number =>
  typeof tokenId === 'number' &&
  Number.isSafeInteger(tokenId) &&
  tokenId >= 0 &&
  tokenId <= MAX_TOKEN_ID;

const isValidCapacity = (
  value: unknown,
): value is { inCapacity: bigint; outCapacity: bigint } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['inCapacity'] === 'bigint' &&
    typeof candidate['outCapacity'] === 'bigint' &&
    candidate['inCapacity'] >= 0n &&
    candidate['outCapacity'] >= 0n
  );
};

export const getTokenCapacity = (
  tokenCapacities: TokenCapContainer,
  tokenId: number
): { inCapacity: bigint; outCapacity: bigint } | null => {
  if (!tokenCapacities || typeof tokenCapacities !== 'object' || Array.isArray(tokenCapacities)) {
    return null;
  }
  if (!isValidTokenId(tokenId)) return null;

  const key = String(tokenId);
  let raw: unknown;
  if (tokenCapacities instanceof Map) {
    raw = tokenCapacities.get(tokenId) ?? tokenCapacities.get(key);
  } else {
    raw = Object.prototype.hasOwnProperty.call(tokenCapacities, key)
      ? tokenCapacities[key]
      : undefined;
  }

  if (!isValidCapacity(raw)) return null;
  return { inCapacity: raw.inCapacity, outCapacity: raw.outCapacity };
};
