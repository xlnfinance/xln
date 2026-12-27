import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { routeKey, type RouteTiming } from '../runtime/financial/route-timings';

export { routeKey };

export const WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives.';
export const DESKTOP_WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives. On Mac, you can hide the window while xln runs in the menu bar.';
export const EXTENSION_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives. You can close this wallet, but keep Chrome running.';

/** `/#pay/<invoice>` is the canonical wallet link. */
export const invoiceLink = (hash: string, href: string): string | null => {
  if (!/^#pay\//i.test(hash)) return null;
  const resolved = new URL(hash, href);
  if (resolved.protocol === 'http:' || resolved.protocol === 'https:') return resolved.href;
  // Capacitor iOS serves the wallet from `xln://localhost`; pass the decoded
  // invoice payload directly so parseXlnInvoice never enters its xln:// host branch.
  try {
    return decodeURIComponent(hash.slice('#pay/'.length)) || null;
  } catch {
    return null;
  }
};

/**
 * A new wallet starts at Home. The address changes before the wallet opens: App applies a link in the hash in the
 * moment the wallet is connected, and a later change would replace the Pay screen that the person came for.
 */
export function openAtHome<T>(
  navigate: (to: { pathname: string; hash: string }, options: { replace: true }) => void,
  hash: string,
  open: () => Promise<T>,
): Promise<T> {
  navigate({ pathname: '/', hash }, { replace: true });
  return open();
}

export function fixedCheckout(invoice: ParsedXlnInvoice | null): invoice is ParsedXlnInvoice & { tokenId: number } {
  return Boolean(invoice?.targetEntityId && invoice.recipientUserId && invoice.amount && invoice.tokenId);
}

/** Compare only funded paths. Unknown routes are available for manual selection. */
export function invoiceRoutes(
  routes: readonly PaymentRouteQuote[],
  capacity: ReadonlyMap<string, bigint>,
  timings: ReadonlyMap<string, RouteTiming> = new Map(),
) {
  const funded = routes.filter(route => (capacity.get(route.path[1] ?? '') ?? 0n) >= route.senderAmount);
  return funded.sort((a, b) => {
    const aTime = timings.get(routeKey(a))?.ms ?? Infinity;
    const bTime = timings.get(routeKey(b))?.ms ?? Infinity;
    if (aTime !== bTime) return aTime - bTime;
    if (a.totalFee !== b.totalFee) return a.totalFee < b.totalFee ? -1 : 1;
    const left = routeKey(a),
      right = routeKey(b);
    return left === right ? 0 : left < right ? -1 : 1;
  }).slice(0, 100);
}

/** A refreshed quote may reorder or remove paths. Never send an unselected substitute. */
export function routeSelection(usable: readonly PaymentRouteQuote[], manualPath: string | null) {
  const selected = manualPath ? usable.find(route => routeKey(route) === manualPath) : usable[0];
  return { selected, manualUnavailable: Boolean(manualPath && !selected && usable.length) };
}
