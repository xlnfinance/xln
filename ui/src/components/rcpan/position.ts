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

// Keep the common denominator until formatting. Catalog rates are for display only.
export function accountScale(tokens: AccountTokenView[], frozen: boolean, catalog: readonly TokenCatalogEntry[]) {
  const metadata = tokens.map(t => getTokenMeta(t.tokenId, catalog));
  const precision = Math.max(0, ...metadata.map(m => m.decimals));
  const weights = metadata.map(m =>
    m.verified ? getAssetUsdMicros(m.symbol) * 10n ** BigInt(precision - m.decimals) : 0n,
  );
  if (!weights.length || weights.some(w => w <= 0n)) return null;
  const rows = tokens.map(token => position(token, frozen));
  const scaled = rows.map((row, i) => ({
    ...row, parts: row.parts.map(amount => amount * valueAt(weights, i)),
  }));
  const first = scaled[0];
  if (!first) return null;
  const sum = (read: (p: Position) => bigint) => rows.reduce((total, p, i) => total + read(p) * valueAt(weights, i), 0n);
  const total = {
    parts: first.parts.map((_, i) => scaled.reduce((amount, row) => amount + valueAt(row.parts, i), 0n)),
    out: sum(p => p.out),
    incoming: sum(p => p.incoming),
    signed: sum(p => p.signed),
    ownLimit: sum(p => p.ownLimit),
    peerLimit: sum(p => p.peerLimit),
  };
  const usd = (value: bigint) => {
    const abs = value < 0n ? -value : value;
    const micros = abs / 10n ** BigInt(precision);
    const sign = value < 0n ? '−' : '';
    if (abs && micros < 10000n) return sign + '<$0.01';
    return sign + '$' + formatAmount(micros, asTokenDecimals(6), 2);
  };
  return { rows: scaled, total, weights, usd };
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
