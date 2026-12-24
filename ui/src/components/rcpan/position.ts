import { hasDollarValue, receiveLane, type CreditWindow } from '../../runtime/financial/receive-capacity';
import { getAssetUsdMicros } from '$lib/utils/assetPricing';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { formatAmount } from '../../runtime/format';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountTokenView } from '../../runtime/views';

export function valueAt(values: readonly bigint[], index: number): bigint {
  const value = values[index];
  if (value === undefined) throw new Error('ACCOUNT_SCALE_DIMENSION_MISMATCH');
  return value;
}

export function position({ derived: d, signed }: AccountTokenView, frozen: boolean) {
  return {
    parts: [d.outOwnCredit, d.outCollateral, d.outPeerCredit, d.inOwnCredit, d.inCollateral, d.inPeerCredit],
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
  row.parts[5] = credit;
  row.incoming = frozen ? 0n : incoming;
  return row;
}

// Keep the common denominator until formatting. Catalog rates are for display only.
export function accountScale(
  tokens: AccountTokenView[],
  frozen: boolean,
  catalog: readonly TokenCatalogEntry[],
  policy: CreditWindow | null = null,
) {
  const metadata = tokens.map(t => getTokenMeta(t.tokenId, catalog));
  const precision = Math.max(0, ...metadata.map(m => m.decimals));
  const weights = metadata.map(m =>
    m.verified ? getAssetUsdMicros(m.symbol) * 10n ** BigInt(precision - m.decimals) : 0n,
  );
  if (!weights.length || weights.some(w => w <= 0n)) return null;
  const rows = tokens.map((token, i) => {
    const row = cappedPosition(token, frozen, policy);
    const w = valueAt(weights, i);
    return {
      parts: row.parts.map(amount => amount * w),
      out: row.out * w,
      incoming: row.incoming * w,
      signed: row.signed * w,
      ownLimit: row.ownLimit * w,
      peerLimit: row.peerLimit * w,
    };
  });
  const first = rows[0];
  if (!first) return null;
  const sum = (read: (p: Position) => bigint, of = rows) => of.reduce((total, p) => total + read(p), 0n);
  const total = {
    parts: first.parts.map((_, i) => sum(p => valueAt(p.parts, i))),
    out: sum(p => p.out),
    incoming: sum(p => p.incoming),
    signed: sum(p => p.signed),
    ownLimit: sum(p => p.ownLimit),
    peerLimit: sum(p => p.peerLimit),
  };
  if (policy && policy.usdRemainingMinor !== null) {
    // One shared pool. Each asset with a dollar value can consume it, but the summary counts it once.
    const pool = policy.usdRemainingMinor * 10n ** BigInt(precision);
    const sharing = rows.filter((_, i) => hasDollarValue(policy, tokens[i]?.tokenId));
    const beyondPool = (read: (p: Position) => bigint) => positive(sum(read, sharing) - pool);
    total.parts[5] = valueAt(total.parts, 5) - beyondPool(p => valueAt(p.parts, 5));
    total.incoming -= beyondPool(p => min(p.incoming, valueAt(p.parts, 5)));
  }
  const usd = (value: bigint) => {
    const abs = value < 0n ? -value : value;
    const micros = abs / 10n ** BigInt(precision);
    const sign = value < 0n ? '−' : '';
    if (abs && micros < 10000n) return sign + '<$0.01';
    return sign + '$' + formatAmount(micros, asTokenDecimals(6), 2);
  };
  return { rows, total, weights, usd };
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
