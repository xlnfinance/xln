import type { PaymentRouteQuote } from '@xln/core/node/api/payments/command';
import { buildWalletPayHref, buildXlnInvoiceUri, parseXlnInvoice, type ParsedXlnInvoice } from '$lib/utils/xlnInvoice';
import { getJurisdictionIdentityRef } from '@xln/core/jurisdiction/machine/jurisdiction-runtime';
import { parseJurisdictionStackIdentity } from '@xln/core/jurisdiction/machine/jurisdiction-stack';
import { isFullEntityIdQuery } from '../runtime/financial/manage-accounts';
import { walletShareBase } from '../runtime/network-input';
import type { WalletView } from '../runtime/views';
import { routeKey, type RouteTiming } from '../runtime/financial/route-timings';

export { routeKey };

export const WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives.';
export const DESKTOP_WALLET_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives. On Mac, you can hide the window while xln runs in the menu bar.';
export const EXTENSION_PAYMENT_HINT =
  'Keep both wallets online and unlocked until the payment arrives. You can close this wallet, but keep Chrome running.';

export type HubInvitation = Pick<ParsedXlnInvoice, 'targetEntityId' | 'jurisdictionId'>;

/** Use the wallet's normal web address, including the site used by an installed app. A separate fragment never opens Pay. */
export function hubInviteHref(wallet: Pick<WalletView, 'frame' | 'entityId'>, servedAt?: string): string | null {
  const active = wallet.frame?.activeEntity;
  if (!active?.summary?.isHub || active.summary.entityId.toLowerCase() !== wallet.entityId) return null;
  if (!isFullEntityIdQuery(wallet.entityId) || /^0x0{64}$/.test(wallet.entityId) || active.core.entityId.toLowerCase() !== wallet.entityId) return null;
  const jurisdictionId = getJurisdictionIdentityRef(active.core.config.jurisdiction);
  if (!parseJurisdictionStackIdentity(jurisdictionId) || jurisdictionId.length > 64) return null;
  const base = walletShareBase(servedAt);
  return buildWalletPayHref({ targetEntityId: wallet.entityId, jurisdictionId }, base).replace('#pay/', '#invite/');
}

/** Only an exact Entity and a chain-qualified Depository. No amounts, credit terms, handles or extra fields. */
export function readHubInvitation(hash: string): HubInvitation | null {
  if (!/^#invite\//i.test(hash)) return null;
  try {
    const payload = decodeURIComponent(hash.slice('#invite/'.length));
    const { targetEntityId, jurisdictionId } = parseXlnInvoice(payload);
    const stack = parseJurisdictionStackIdentity(jurisdictionId);
    if (!targetEntityId || /^0x0{64}$/.test(targetEntityId) || !stack || getJurisdictionIdentityRef(stack) !== jurisdictionId) return null;
    const invitation = { targetEntityId, jurisdictionId };
    return buildXlnInvoiceUri(invitation) === payload ? invitation : null;
  } catch {
    return null;
  }
}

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
