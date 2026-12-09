/**
 * Protocol coordinate units.
 *
 * These brands are minted only after an exact integer/range check. They are
 * intentionally boundary-focused: committed schemas keep their primitive
 * representation and reducers can continue to perform ordinary arithmetic.
 */
// The ABI token domain is uint16 in both engines; no environment/config read mints a brand.
export const MAX_TOKEN_ID = 0xffff;
export const MAX_SAFE_UNIX_MS = Number.MAX_SAFE_INTEGER;
const MAX_SAFE_UNIX_S_FOR_MS = Math.floor(MAX_SAFE_UNIX_MS / 1_000);

declare const TokenIdBrand: unique symbol;
declare const UnixMsBrand: unique symbol;
declare const UnixSBrand: unique symbol;
declare const JHeightBrand: unique symbol;
declare const RuntimeHeightBrand: unique symbol;
declare const EntityHeightBrand: unique symbol;
declare const AccountHeightBrand: unique symbol;
declare const UsdPriceTicksBrand: unique symbol;
declare const UsdMarketCapTicksBrand: unique symbol;

export type TokenId = number & { readonly [TokenIdBrand]: typeof TokenIdBrand };
export type UnixMs = number & { readonly [UnixMsBrand]: typeof UnixMsBrand };
export type UnixS = number & { readonly [UnixSBrand]: typeof UnixSBrand };
export type JHeight = number & { readonly [JHeightBrand]: typeof JHeightBrand };
export type RuntimeHeight = number & { readonly [RuntimeHeightBrand]: typeof RuntimeHeightBrand };
export type EntityHeight = number & { readonly [EntityHeightBrand]: typeof EntityHeightBrand };
export type AccountHeight = number & { readonly [AccountHeightBrand]: typeof AccountHeightBrand };
export type UsdPriceTicks = bigint & { readonly [UsdPriceTicksBrand]: typeof UsdPriceTicksBrand };
export type UsdMarketCapTicks = bigint & { readonly [UsdMarketCapTicksBrand]: typeof UsdMarketCapTicksBrand };

// Token zero is representable in the uint16 protocol domain; individual actions
// may require a positive asset id. Range validation belongs to this constructor.
const formatUnitValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
};

const isTokenId = (value: unknown): value is TokenId =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TOKEN_ID;

export const asTokenId = (value: unknown, code = 'ACCOUNT_TX_TOKEN_ID_INVALID'): TokenId => {
  if (!isTokenId(value)) throw new Error(`${code}:${formatUnitValue(value)}`);
  return value;
};

const requireCoordinate = (value: number, code: string): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${code}:${formatUnitValue(value)}`);
  }
  return value;
};

export const toUnixMs = (value: number): UnixMs =>
  requireCoordinate(value, 'PROTOCOL_UNIX_MS_INVALID') as UnixMs;

export const toUnixS = (value: number): UnixS =>
  requireCoordinate(value, 'PROTOCOL_UNIX_S_INVALID') as UnixS;

export const toJHeight = (value: number): JHeight =>
  requireCoordinate(value, 'PROTOCOL_J_HEIGHT_INVALID') as JHeight;

export const toRuntimeHeight = (value: number): RuntimeHeight =>
  requireCoordinate(value, 'PROTOCOL_RUNTIME_HEIGHT_INVALID') as RuntimeHeight;

export const toEntityHeight = (value: number): EntityHeight =>
  requireCoordinate(value, 'PROTOCOL_ENTITY_HEIGHT_INVALID') as EntityHeight;

export const toAccountHeight = (value: number): AccountHeight =>
  requireCoordinate(value, 'PROTOCOL_ACCOUNT_HEIGHT_INVALID') as AccountHeight;

export const toUsdPriceTicks = (value: bigint): UsdPriceTicks => {
  if (typeof value !== 'bigint' || value <= 0n) throw new Error(`PROTOCOL_USD_PRICE_TICKS_INVALID:${formatUnitValue(value)}`);
  return value as UsdPriceTicks;
};

export const toUsdMarketCapTicks = (value: bigint): UsdMarketCapTicks => {
  if (typeof value !== 'bigint' || value <= 0n) throw new Error(`PROTOCOL_USD_MARKET_CAP_TICKS_INVALID:${formatUnitValue(value)}`);
  return value as UsdMarketCapTicks;
};

/** Exact, named conversion at the off-chain/on-chain time-unit boundary. */
export const unixMsToUnixSFloor = (value: UnixMs): UnixS =>
  toUnixS(Math.floor(value / 1_000));

export const unixSToUnixMs = (value: UnixS): UnixMs =>
  toUnixMs(value * 1_000);

export const unixSToUnixMsClamped = (value: UnixS): UnixMs => {
  const valid = toUnixS(value);
  return valid > MAX_SAFE_UNIX_S_FOR_MS ? toUnixMs(MAX_SAFE_UNIX_MS) : unixSToUnixMs(valid);
};

/**
 * Convert an exclusive bigint unix-ms deadline to the greatest representable
 * inclusive unix-second deadline. Account state intentionally keeps bigint
 * arithmetic; only the ABI boundary receives the branded second value.
 */
export const exclusiveUnixMsBigIntToUnixS = (
  value: bigint,
  invalidCode: string,
): UnixS => {
  if (typeof value !== 'bigint') throw new Error(invalidCode);
  const seconds = (value - 1n) / 1_000n;
  if (seconds <= 0n || seconds > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(invalidCode);
  }
  return toUnixS(Number(seconds));
};
