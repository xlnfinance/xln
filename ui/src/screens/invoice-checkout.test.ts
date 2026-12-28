import { expect, test } from 'bun:test';
import { buildPaymentRuntimeInput, type PaymentRouteQuote } from '../../../core/node/api/payments/command';
import { parseXlnInvoice } from '../../../frontend/src/lib/utils/xlnInvoice';
import type { WalletView } from '../runtime/views';
import { walletShareBase } from '../runtime/network-input';
import { fixedCheckout, hubInviteHref, readHubInvitation, invoiceLink, invoiceRoutes, openAtHome, routeKey, routeSelection } from './invoice-checkout';
import { invoiceNote } from './pay-intent';

const self = '0x' + '0'.repeat(64);
const shop = '0x' + '1'.repeat(64);
const alice = '0x' + '2'.repeat(64);
const bob = '0x' + '3'.repeat(64);
const origin = 'http://127.0.0.1:5183/ui/';
const description = 'Custody invoice:inv_' + 'a'.repeat(32);
const uid = 'usr_' + 'b'.repeat(20);
const uri = shop + '?' + new URLSearchParams({ token: '1', amount: '1.25', desc: description, u: uid });
const hash = '#pay/' + encodeURIComponent(uri);

function quote(via: string[], fee: bigint): PaymentRouteQuote {
  const path = [self, ...via, shop];
  return {
    path,
    totalFee: fee,
    senderAmount: 1_250_000n + fee,
    recipientAmount: 1_250_000n,
    hops: path.slice(1).map((to, index) => ({ from: path[index]!, to, fee: index === 1 ? fee : 0n, feePPM: 0 })),
  };
}

test('only a payment link opens a payment, with its person, amount and reference', () => {
  const parsed = parseXlnInvoice(invoiceLink(hash, origin)!);
  expect(parsed.targetEntityId).toBe(shop);
  expect(parsed.amount).toBe('1.25');
  expect(fixedCheckout(parsed)).toBe(true);
  expect(fixedCheckout({ ...parsed, amount: '' })).toBe(false);
  expect(fixedCheckout({ ...parsed, recipientUserId: '' })).toBe(false);
  expect(invoiceLink('#xln-login?request=other', origin)).toBeNull();
  expect(invoiceLink('', origin)).toBeNull();

  // Capacitor iOS uses an `xln://localhost` origin; invoiceLink returns the decoded payload.
  const iosLink = invoiceLink(hash, 'xln://localhost/');
  if (!iosLink) throw new Error('expected decoded iOS invoice payload');
  const iosParsed = parseXlnInvoice(iosLink);
  expect(iosParsed.targetEntityId).toBe(shop);
  expect(iosParsed.amount).toBe('1.25');
});

test('invitation links preserve a web stand and use the hosted wallet for packaged apps', () => {
  const site = 'https://wallet.example.org';
  for (const web of [origin, 'http://localhost:5173/', 'http://[::1]:8080/test/', site + '/nested/ui/']) {
    expect(walletShareBase(web + '?session=private#old', undefined, site)).toBe(web);
  }
  for (const packaged of ['https://localhost/', 'http://tauri.localhost/', 'xln://localhost/', 'file:///app/']) {
    expect(walletShareBase(packaged, undefined, site)).toBe(site + '/ui/');
    expect(walletShareBase(packaged, undefined, 'https://localhost')).toBe('https://xln.finance/ui/');
  }
  expect(walletShareBase(origin, site)).toBe(site + '/ui/');
  expect(walletShareBase(origin, 'http://127.0.0.1:8000')).toBe('https://xln.finance/ui/');
});

test('only the active hub can copy its account invitation, carrying its exact chain and Depository', () => {
  const depositoryAddress = '0x' + 'ab'.repeat(20);
  const hub = (isHub: boolean, chainId = 31337) => ({
    entityId: shop,
    frame: { activeEntity: {
      summary: { entityId: shop, isHub },
      core: { entityId: shop, config: { jurisdiction: { chainId, depositoryAddress } } },
    } } as unknown as WalletView['frame'],
  });
  const link = hubInviteHref(hub(true), origin + '?session=private#old');
  if (!link) throw new Error('Missing account invitation');
  expect(link).toStartWith(origin + '#invite/');
  const fragment = new URL(link).hash;
  expect(invoiceLink(fragment, origin)).toBeNull();
  expect(readHubInvitation(fragment)).toEqual({ targetEntityId: shop, jurisdictionId: 'stack:31337:' + depositoryAddress });
  for (const packaged of ['xln://localhost/', 'https://localhost/', 'http://tauri.localhost/']) {
    expect(hubInviteHref(hub(true), packaged)).toBe('https://xln.finance/ui/' + fragment);
  }
  expect(hubInviteHref(hub(false), origin)).toBeNull();
  expect(hubInviteHref(hub(true, 0), origin)).toBeNull();
  expect(hubInviteHref({ ...hub(true), entityId: alice }, origin)).toBeNull();
  for (const extra of ['&amount=123', '&token=1', '&target=' + bob, '&jId=Another', '&credit=1000']) {
    expect(readHubInvitation(fragment + encodeURIComponent(extra))).toBeNull();
  }
  for (const raw of [hash, '#invite/%', '#invite/' + shop, '#invite/' + encodeURIComponent(shop + '?jId=Testnet')])
    expect(readHubInvitation(raw)).toBeNull();
});

test('a newcomer who makes a wallet from a payment link lands on that payment', async () => {
  const visit = async (link: string) => {
    let address = { pathname: '/', hash: link };
    await openAtHome(to => { address = to; }, link, async () => {
      // App applies the link in the moment the wallet is connected, and that is before its opening ends.
      if (invoiceLink(address.hash, origin)) address = { pathname: '/pay', hash: '' };
    });
    return address;
  };
  expect(await visit(hash)).toEqual({ pathname: '/pay', hash: '' });
  expect(await visit('#xln-login?request=other')).toEqual({ pathname: '/', hash: '#xln-login?request=other' });
  expect(await visit('')).toEqual({ pathname: '/', hash: '' });
});

test('locked checkout sends the exact seller and invoice reference in one HTLC', () => {
  const invoice = parseXlnInvoice(origin + hash);
  if (!fixedCheckout(invoice)) throw Error('expected exact shop invoice');
  const note = invoiceNote(invoice);
  expect(note.locked).toBe(true);
  const command = buildPaymentRuntimeInput({
    entityId: self,
    signerId: '0x' + 'a'.repeat(40),
    targetEntityId: invoice.targetEntityId,
    tokenId: invoice.tokenId,
    deliveryMode: 'instant',
    description: note.description,
    route: quote([alice], 8n),
  });
  expect(command.entityInputs).toHaveLength(1);
  expect(command.entityInputs[0]!.entityTxs).toEqual([
    {
      type: 'htlcPayment',
      data: {
        targetEntityId: shop,
        tokenId: 1,
        amount: 1_250_000n,
        maxSenderDebit: 1_250_008n,
        route: [self, alice, shop],
        deliveryMode: 'instant',
        description: description + ' | uid:' + uid,
      },
    },
  ]);
});

test('without confirmed history route selection uses fees with no hop-count preference', () => {
  const cheapest = quote([bob, alice], 0n);
  const short = quote([alice], 7n);
  const direct = quote([], 0n);
  const available = new Map([
    [bob, 1_250_000n],
    [alice, 1_250_007n],
  ]);
  expect(invoiceRoutes([cheapest, short, direct], available)).toEqual([cheapest, short]);
  available.set(alice, 1_250_006n);
  expect(invoiceRoutes([short, cheapest], available)).toEqual([cheapest]);
  available.set(shop, 1_250_000n);
  expect(invoiceRoutes([cheapest, direct], available)).toEqual([direct, cheapest]);
  expect(invoiceRoutes([direct], new Map())).toEqual([]);
});

test('unknown timings use a stable fee order and never replace an unavailable manual selection', () => {
  const a = quote([alice], 5n),
    b = quote([bob], 5n);
  const budget = new Map([
    [alice, 2_000_000n],
    [bob, 2_000_000n],
  ]);
  expect(invoiceRoutes([b, a], budget)).toEqual([a, b]);
  const revised = quote([bob], 1n);
  const latest = invoiceRoutes([a, revised], budget);
  expect(routeSelection(latest, null).selected).toBe(revised);
  expect(routeSelection(latest, routeKey(a)).selected).toBe(a);
  expect(routeSelection([revised], routeKey(a))).toEqual({ selected: undefined, manualUnavailable: true });
  expect(routeSelection([revised], null)).toEqual({ selected: revised, manualUnavailable: false });
});

test('a measured, longer and more expensive path wins only while it is funded including fees', () => {
  const direct = quote([], 0n);
  const fast = quote([alice, bob], 7n);
  const unknown = quote([bob], 0n);
  const timings = new Map([
    [routeKey(direct), { ms: 920, samples: 7, expiresAt: 5000 }],
    [routeKey(fast), { ms: 93, samples: 4, expiresAt: 5000 }],
  ]);
  const available = new Map([[shop, 1_250_000n], [alice, 1_250_007n], [bob, 1_250_000n]]);
  const ranked = invoiceRoutes([direct, unknown, fast], available, timings);
  expect(ranked).toEqual([fast, direct, unknown]);
  expect(routeSelection(ranked, null).selected).toBe(fast);
  expect(routeSelection(ranked, routeKey(direct)).selected).toBe(direct);
  expect(routeSelection(ranked, routeKey(unknown)).selected).toBe(unknown);
  available.set(alice, 1_250_006n);
  const underfunded = invoiceRoutes(ranked, available, timings);
  expect(underfunded).toEqual([direct, unknown]);
  expect(routeSelection(underfunded, routeKey(fast))).toEqual({ selected: undefined, manualUnavailable: true });
});

test('a timing tie breaks on fee, never the number of relays', () => {
  const shorter = quote([alice], 9n);
  const cheaper = quote([bob, alice], 1n);
  const both = { ms: 220, samples: 3, expiresAt: 5000 };
  const times = new Map([[routeKey(shorter), both], [routeKey(cheaper), both]]);
  const capacity = new Map([[alice, 2_000_000n], [bob, 2_000_000n]]);
  expect(invoiceRoutes([shorter, cheaper], capacity, times)).toEqual([cheaper, shorter]);
});
