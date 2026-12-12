import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import type { ParsedXlnInvoice } from '$lib/utils/xlnInvoice';

/** A demo unlock can replace the URL with Home before the wallet is connected. */
export function invoiceLinkAfterGate(hash: string, href: string, pending: string | null): string | null {
  if (!hash) return pending;
  return /^#pay\//i.test(hash) ? new URL(hash, href).href : null;
}

export function fixedCheckout(invoice: ParsedXlnInvoice | null): invoice is ParsedXlnInvoice & { tokenId: number } {
  return Boolean(invoice?.targetEntityId && invoice.recipientUserId && invoice.amount && invoice.tokenId);
}

export const routeKey = (route: PaymentRouteQuote) => route.path.join(',');

/** Runtime quotes carry fee and path, not measured end-to-end latency. */
export function invoiceRoutes(routes: readonly PaymentRouteQuote[], capacity: ReadonlyMap<string, bigint>) {
  const funded = routes.filter(route => (capacity.get(route.path[1] ?? '') ?? 0n) >= route.senderAmount);
  return funded.sort((a, b) => {
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    if (a.totalFee !== b.totalFee) return a.totalFee < b.totalFee ? -1 : 1;
    const left = routeKey(a),
      right = routeKey(b);
    return left === right ? 0 : left < right ? -1 : 1;
  });
}

/** A refreshed quote may reorder or remove paths. Never send an unselected substitute. */
export function routeSelection(usable: readonly PaymentRouteQuote[], manualPath: string | null) {
  const selected = manualPath ? usable.find(route => routeKey(route) === manualPath) : usable[0];
  return { selected, manualUnavailable: Boolean(manualPath && !selected && usable.length) };
}
