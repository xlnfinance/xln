import { hasDollarValue, receiveLane, type CreditWindow } from '../../runtime/financial/receive-capacity';
import { getAssetUsdMicros } from '$lib/utils/assetPricing';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { formatAmount } from '../../runtime/format';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountTokenView, AccountView } from '../../runtime/views';

export function valueAt(values: readonly bigint[], index: number): bigint {
  const value = values[index];
  if (value === undefined) throw new Error('ACCOUNT_SCALE_DIMENSION_MISMATCH');
  return value;
}

/** A frozen Account lends nothing, so its unused credit is not part of the line. */
export function position({ derived: d, signed }: AccountTokenView, frozen: boolean) {
  return {
    parts: [
      frozen ? 0n : d.outOwnCredit, d.outCollateral, d.outPeerCredit,
      d.inOwnCredit, d.inCollateral, frozen ? 0n : d.inPeerCredit,
    ],
    holdOut: d.outTotalHold,
    holdIn: d.inTotalHold,
    out: frozen ? 0n : d.outCapacity,
    incoming: frozen ? 0n : d.inCapacity,
    ownLimit: d.ownCreditLimit,
    peerLimit: d.peerCreditLimit,
    signed,
  };
}
export type Position = ReturnType<typeof position>;

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const positive = (n: bigint) => (n > 0n ? n : 0n);

// The committed evaluation decides how much credit is left.
// The catalog rate below only aligns rails, never authorizes credit.
export function cappedPosition(token: AccountTokenView, frozen: boolean, policy: CreditWindow | null) {
  const row = position(token, frozen);
  if (!policy) return row;
  const { credit, incoming } = receiveLane(token, policy);
  row.parts[5] = frozen ? 0n : credit;
  row.incoming = frozen ? 0n : incoming;
  return row;
}

const scaled = (row: Position, weight: bigint): Position => ({
  parts: row.parts.map(amount => amount * weight),
  holdOut: row.holdOut * weight,
  holdIn: row.holdIn * weight,
  out: row.out * weight,
  incoming: row.incoming * weight,
  signed: row.signed * weight,
  ownLimit: row.ownLimit * weight,
  peerLimit: row.peerLimit * weight,
});

export function addPositions(rows: readonly Position[]): Position {
  const sum = (read: (p: Position) => bigint) => rows.reduce((total, p) => total + read(p), 0n);
  return {
    parts: [0, 1, 2, 3, 4, 5].map(i => sum(p => valueAt(p.parts, i))),
    holdOut: sum(p => p.holdOut),
    holdIn: sum(p => p.holdIn),
    out: sum(p => p.out),
    incoming: sum(p => p.incoming),
    signed: sum(p => p.signed),
    ownLimit: sum(p => p.ownLimit),
    peerLimit: sum(p => p.peerLimit),
  };
}

type Catalog = readonly TokenCatalogEntry[];

/** Every dollar amount has this many digits, so rows of different Accounts and networks can be added and compared. */
const USD_DECIMALS = 42;
const MICRO_DECIMALS = 6;
export const USD_UNIT = 10n ** BigInt(USD_DECIMALS);
const PER_MICRO = 10n ** BigInt(USD_DECIMALS - MICRO_DECIMALS);

/** Dollar units for one unit of the token, or 0 when no price is known. */
function usdWeight(tokenId: number, catalog: Catalog): bigint {
  const meta = getTokenMeta(tokenId, catalog);
  const digits = USD_DECIMALS - MICRO_DECIMALS - meta.decimals;
  return meta.verified && digits >= 0 ? getAssetUsdMicros(meta.symbol) * 10n ** BigInt(digits) : 0n;
}

/** A round amount of the legend: $5,000, $20M. */
export function roundUsdText(value: bigint): string {
  const dollars = value / USD_UNIT;
  const [size, unit] = dollars >= 10n ** 9n ? [10n ** 9n, 'B'] : dollars >= 10n ** 6n ? [10n ** 6n, 'M'] : [1n, ''];
  return unit ? `$${dollars / size}${unit}` : usdText(value);
}

/** Dollars of a position from this file. */
export function usdText(value: bigint): string {
  const abs = value < 0n ? -value : value;
  const micros = abs / PER_MICRO;
  const sign = value < 0n ? '−' : '';
  if (abs && micros < 10000n) return sign + '<$0.01';
  return sign + '$' + formatAmount(micros, asTokenDecimals(MICRO_DECIMALS), 2).replace(/\.\d$/, '$&0');
}

/** One amount outside a bilateral line: secured money, a promise without collateral, or a debt. */
const loose = (amount: bigint, part: 1 | 2 | 3, holdIn = 0n): Position => ({
  parts: [0, 1, 2, 3, 4, 5].map(i => (i === part ? amount : 0n)),
  holdOut: 0n,
  holdIn,
  out: 0n,
  incoming: 0n,
  signed: part === 3 ? -amount : amount,
  ownLimit: 0n,
  peerLimit: 0n,
});

/** Reserve and External on-chain: nobody owes anything here. `pending` is on its way in. */
export function cashPosition(tokenId: number, amount: bigint, pending: bigint, catalog: Catalog): Position | null {
  const weight = usdWeight(tokenId, catalog);
  return weight > 0n ? scaled(loose(amount, 1, pending), weight) : null;
}

/** The coin that pays for network fees. It has no number in the contract, so its symbol finds the rate. */
export function coinPosition(coin: { symbol: string; decimals: number }, amount: bigint): Position | null {
  const rate = getAssetUsdMicros(coin.symbol);
  return rate > 0n ? scaled(loose(amount, 1), rate * 10n ** BigInt(USD_DECIMALS - MICRO_DECIMALS - coin.decimals)) : null;
}

/** Savings are a promise of the bank, a loan is a debt. Both change the total, and no token line holds them. */
export const claimLine = (amount: bigint): Position => (amount < 0n ? loose(-amount, 3) : loose(amount, 2));

/** The same in dollars. */
export function claimPosition(tokenId: number, amount: bigint, catalog: Catalog): Position | null {
  const weight = usdWeight(tokenId, catalog);
  return weight > 0n ? scaled(claimLine(amount), weight) : null;
}

/** One token of an Account in dollars, or null when no price is known. */
export function tokenPosition(
  token: AccountTokenView,
  account: Pick<AccountView, 'disputed' | 'creditorPolicy'>,
  catalog: Catalog,
): Position | null {
  return accountScale([token], account.disputed, catalog, account.creditorPolicy ?? null)?.total ?? null;
}

/** A whole Account in dollars. Tokens without a price are left out, as they are in the sum beside it. */
export function accountPosition(
  account: Pick<AccountView, 'tokens' | 'disputed' | 'creditorPolicy'>,
  catalog: Catalog,
): Position {
  const priced = account.tokens.filter(token => usdWeight(token.tokenId, catalog) > 0n);
  return accountScale(priced, account.disputed, catalog, account.creditorPolicy ?? null)?.total ?? addPositions([]);
}

// Keep the common denominator until formatting. Catalog rates are for display only.
export function accountScale(
  tokens: AccountTokenView[],
  frozen: boolean,
  catalog: readonly TokenCatalogEntry[],
  policy: CreditWindow | null = null,
) {
  const weights = tokens.map(token => usdWeight(token.tokenId, catalog));
  if (!weights.length || weights.some(w => w <= 0n)) return null;
  const rows = tokens.map((token, i) => scaled(cappedPosition(token, frozen, policy), valueAt(weights, i)));
  const sum = (read: (p: Position) => bigint, of: Position[]) => of.reduce((total, p) => total + read(p), 0n);
  const total = addPositions(rows);
  if (policy && policy.usdRemainingMinor !== null) {
    // One shared pool. Each asset with a dollar value can consume it, but the summary counts it once.
    const pool = policy.usdRemainingMinor * PER_MICRO;
    const sharing = rows.filter((_, i) => hasDollarValue(policy, tokens[i]?.tokenId));
    const beyondPool = (read: (p: Position) => bigint) => positive(sum(read, sharing) - pool);
    total.parts[5] = valueAt(total.parts, 5) - beyondPool(p => valueAt(p.parts, 5));
    total.incoming -= beyondPool(p => min(p.incoming, valueAt(p.parts, 5)));
  }
  return { rows, total, weights, usd: usdText };
}

export function geometry(row: Position, scale: Position) {
  const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
  const span = sum(row.parts);
  const max = sum(scale.parts);
  if (!span || !max) return null;
  const marker = sum(scale.parts.slice(0, 3));
  const left = marker - sum(row.parts.slice(0, 3));
  const percent = (value: bigint) => Number((value * 1000000n) / max) / 10000 + '%';
  return { left, span, marker, max, percent };
}
