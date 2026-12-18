import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { routeKey, type RouteTiming } from '../runtime/financial/route-timings';

export { routeKey };

export const WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives.';
export const DESKTOP_WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives. On Mac, you can hide the window while XLN runs in the menu bar.';

/** A demo unlock can replace the URL with Home before the wallet is connected. */
export function invoiceLinkAfterGate(hash: string, href: string, pending: string | null): string | null {
  if (!hash) return pending;
  return /^#pay\//i.test(hash) ? new URL(hash, href).href : null;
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
