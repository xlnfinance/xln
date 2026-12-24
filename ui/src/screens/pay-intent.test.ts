import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';
import {
  buildXlnHandleDeepLink,
  buildXlnHandleLink,
  normalizeXlnHandle,
  parseXlnInvoice,
} from '../../../frontend/src/lib/utils/xlnInvoice';
import {
  buildHandleDirectoryMessage,
  resolveHandleFromProfiles,
  resolveXlnHandle,
  type SignedHandleDirectoryRecord,
} from '../runtime/handles';
import { invoiceNote, needsHub, resolvePayRecipient } from './pay-intent';

const first = `0x${'1'.repeat(64)}`;
const second = `0x${'2'.repeat(64)}`;
const known = [
  { entityId: first, label: 'Alice' },
  { entityId: second, label: 'Alice' },
];

test('a payment needs an open Account with a hub, or a direct one with the person', () => {
  const hub = { counterpartyId: first, isHub: true, disputed: false };
  const friend = { counterpartyId: second, isHub: false, disputed: false };
  expect(needsHub([], first)).toBe(true);
  expect(needsHub([], '')).toBe(true);
  expect(needsHub([{ ...hub, disputed: true }], second)).toBe(true);
  expect(needsHub([friend], first)).toBe(true);
  expect(needsHub([friend], second)).toBe(false);
  expect(needsHub([friend], '')).toBe(false);
  expect(needsHub([hub], second)).toBe(false);
});

async function signDirectoryRecord(
  signer: ReturnType<typeof Wallet.createRandom>,
  handle: string,
  entityId: string,
  expiresAt = Date.now() + 60_000,
): Promise<SignedHandleDirectoryRecord> {
  const signerId = signer.address.toLowerCase();
  const message = buildHandleDirectoryMessage({ handle, entityId, signerId, expiresAt });
  const foundationSig = await signer.signMessage(message);
  return { handle, entityId, foundationSig, signerId, expiresAt };
}

test('a picked recipient retains its identity despite duplicate or changed gossip labels', () => {
  expect(resolvePayRecipient('Alice', second, known).target).toBe(second);
  expect(resolvePayRecipient('Alice', second, [{ entityId: first, label: 'Alice' }]).target).toBe(second);
});

test('editing a selection to an ambiguous typed name refuses payment until an explicit pick', () => {
  expect(resolvePayRecipient(' ALICE ', null, known, resolveHandleFromProfiles('alice', known))).toEqual({
    target: '',
    ambiguous: true,
  });
  const alone = [{ entityId: first, label: 'Alice' }];
  expect(resolvePayRecipient('Alice', null, alone, resolveHandleFromProfiles('alice', alone))).toEqual({
    target: first,
    ambiguous: false,
  });
  expect(resolvePayRecipient(second.toUpperCase(), null, known).target).toBe(second);
  expect(resolvePayRecipient('unknown', null, known).target).toBe('');
  expect(resolvePayRecipient('', null, known).target).toBe('');
});

test('custody invoices preserve the exact uid note and lock, with or without a description', () => {
  const invoice = parseXlnInvoice(`xln://pay?target=${second}&desc=Lunch&u=alice`);
  expect(invoiceNote(invoice)).toEqual({ description: 'Lunch | uid:alice', locked: true });
  expect(invoiceNote({ ...invoice, description: '' })).toEqual({ description: 'uid:alice', locked: true });
  expect(invoiceNote({ ...invoice, recipientUserId: '', noteLocked: false })).toEqual({
    description: 'Lunch',
    locked: true,
  });
  expect(invoiceNote({ ...invoice, recipientUserId: '', description: '', noteLocked: true })).toEqual({
    description: '',
    locked: true,
  });
});

test('a new plain invoice clears any prior custody attribution and unlocks the note', () => {
  expect(invoiceNote(parseXlnInvoice(`xln://pay?target=${second}`))).toEqual({ description: '', locked: false });
});

test('normalizeXlnHandle normalizes valid handles and rejects whitespace, invalid chars, and 0x strings', () => {
  expect(normalizeXlnHandle('@homakov')).toBe('homakov');
  expect(normalizeXlnHandle('homakov')).toBe('homakov');
  expect(normalizeXlnHandle('@Homakov.dev_1-a')).toBe('homakov.dev_1-a');
  expect(normalizeXlnHandle('ab')).toBe('ab');
  expect(normalizeXlnHandle('a'.repeat(32))).toBe('a'.repeat(32));

  for (const bad of [
    '',
    '@',
    'a',
    'a'.repeat(33),
    ' homakov',
    'homakov ',
    'hom akov',
    '@hom akov',
    '@@homakov',
    '.homakov',
    '-homakov',
    '_homakov',
    'homakov!',
    '0x1234',
    '@0x1234',
    '0Xabcd',
    first,
    'app',
    'home',
    'pay',
    '@pay',
    'swap',
    'lend',
    'assets',
    'settings',
    'receive',
    'move',
  ]) {
    expect(normalizeXlnHandle(bad)).toBeNull();
  }
});

test('resolveXlnHandle verifies Foundation signed directory records before falling back to gossip', async () => {
  const foundation = Wallet.createRandom();
  const impostor = Wallet.createRandom();
  const gossipClashes = [
    { entityId: first, label: 'homakov' },
    { entityId: second, label: 'homakov' },
  ];

  const valid = await signDirectoryRecord(foundation, 'homakov', first);
  const resolved = await resolveXlnHandle('@homakov', gossipClashes, {
    lookup: () => valid,
    trustedSigners: [foundation.address],
  });
  expect(resolved).toMatchObject({
    handle: 'homakov',
    entityId: first,
    source: 'directory',
    verified: true,
    ambiguous: false,
  });
  expect(resolvePayRecipient('homakov', null, gossipClashes, resolved)).toEqual({
    target: first,
    ambiguous: false,
  });
  expect(resolvePayRecipient('@homakov', null, gossipClashes, resolved)).toEqual({
    target: first,
    ambiguous: false,
  });
  // While the directory has not answered for this handle, a gossip name is not a recipient.
  const impostorOnly = [{ entityId: second, label: 'homakov' }];
  const pending = { target: '', ambiguous: false };
  expect(resolvePayRecipient('homakov', null, impostorOnly)).toEqual(pending);
  expect(resolvePayRecipient('homakov', null, impostorOnly, resolveHandleFromProfiles('other', impostorOnly))).toEqual(pending);

  // Untrusted signer, tampered payload, or expired record resolves through gossip and refuses to guess.
  const untrusted = await signDirectoryRecord(impostor, 'homakov', second);
  const fromUntrusted = await resolveXlnHandle('@homakov', gossipClashes, {
    lookup: () => untrusted,
    trustedSigners: [foundation.address],
  });
  expect(fromUntrusted).toMatchObject({ handle: 'homakov', entityId: '', source: 'none', verified: false, ambiguous: true });

  const expired = await signDirectoryRecord(foundation, 'homakov', first, 100);
  const fromExpired = await resolveXlnHandle('@homakov', [{ entityId: second, label: 'homakov' }], {
    lookup: () => expired,
    trustedSigners: [foundation.address],
    nowMs: 200,
  });
  expect(fromExpired).toMatchObject({
    handle: 'homakov',
    entityId: second,
    source: 'gossip',
    verified: false,
    ambiguous: false,
  });
});

test('a self-signed directory record is worth nothing when no trusted signer is configured', async () => {
  const impostor = Wallet.createRandom();
  const record = await signDirectoryRecord(impostor, 'homakov', second);
  for (const trustedSigners of [[], undefined]) {
    const resolved = await resolveXlnHandle('@homakov', [], { lookup: () => record, trustedSigners });
    expect(resolved).toMatchObject({ entityId: '', source: 'none', verified: false });
  }
});

test('resolveXlnHandle fetches configured directory URL cleanly and falls back on network failure', async () => {
  const foundation = Wallet.createRandom();
  const record = await signDirectoryRecord(foundation, 'homakov', first);
  let requestedUrl = '';
  const fromFetch = await resolveXlnHandle('@homakov', [], {
    directoryUrl: 'https://directory.example.test/handles',
    trustedSigners: [foundation.address],
    fetchImpl: async input => {
      requestedUrl = String(input);
      return new Response(JSON.stringify(record), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  expect(requestedUrl).toBe('https://directory.example.test/handles/homakov');
  expect(fromFetch.entityId).toBe(first);
  expect(fromFetch.verified).toBe(true);

  const fromOffline = await resolveXlnHandle('@homakov', [{ entityId: second, label: 'homakov' }], {
    directoryUrl: 'https://directory.example.test/handles',
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  expect(fromOffline).toMatchObject({ entityId: second, source: 'gossip', ambiguous: false });
});

test('parseXlnInvoice and buildXlnHandleLink support clean @-free handle URLs, optional @, and every cadence', () => {
  const webLink = buildXlnHandleLink('@Homakov', {
    amount: '25',
    tokenId: 1,
    description: 'Coffee',
    recurringInterval: '30d',
  });
  expect(webLink).toBe('https://xln.finance/pay/homakov?token=1&amount=25&desc=Coffee&every=30d');
  expect(parseXlnInvoice(webLink)).toMatchObject({
    source: 'wallet-url',
    targetEntityId: '',
    targetHandle: 'homakov',
    amount: '25',
    tokenId: 1,
    description: 'Coffee',
    recurringInterval: '30d',
  });

  const deepLink = buildXlnHandleDeepLink('homakov', { amount: '25', tokenId: 1 });
  expect(deepLink).toBe('xln://pay/homakov?token=1&amount=25');
  expect(parseXlnInvoice(deepLink)).toMatchObject({
    source: 'app-url',
    targetEntityId: '',
    targetHandle: 'homakov',
    amount: '25',
    tokenId: 1,
  });

  for (const variant of [
    'https://xln.finance/pay/@homakov?amount=25&token=1',
    'xln://homakov?amount=25&token=1',
    'xln://@homakov?amount=25&token=1',
    'xln://pay/@homakov?amount=25&token=1',
  ]) {
    expect(parseXlnInvoice(variant)).toMatchObject({
      targetEntityId: '',
      targetHandle: 'homakov',
      amount: '25',
      tokenId: 1,
    });
  }

  for (const bad of [
    `https://xln.finance/pay/homakov?target=${first}`,
    `xln://pay/homakov?target=${first}`,
    'https://xln.finance/pay/homakov/extra?amount=5',
    'xln://pay/homakov/extra?amount=5',
    'xln://homakov/extra?amount=5',
    'https://xln.finance/pay/swap?amount=5',
    'https://xln.finance/pay/0x1234?amount=5',
    'https://xln.finance/pay/homakov?amount=20&every=0d',
    'https://xln.finance/pay/homakov?amount=20&every=30s',
    'https://xln.finance/pay/homakov?amount=20&every=30d&every=7d',
    'https://evil.example/pay/homakov?amount=25',
  ]) {
    expect(() => parseXlnInvoice(bad)).toThrow();
  }
  expect(() => buildXlnHandleLink('0x1234')).toThrow('Invalid xln handle');
  expect(() => buildXlnHandleLink('homakov', { recurringInterval: '0d' })).toThrow(
    'Invoice contains an invalid recurring interval',
  );
});
