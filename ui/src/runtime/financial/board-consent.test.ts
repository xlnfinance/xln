import { describe, expect, test } from 'bun:test';
import { Wallet, ZeroAddress, isHexString, keccak256 } from 'ethers';
import { deriveInitialBoardSeed } from '@xln/core/runtime/registration/entity-creation/crypto';
import {
  assertBoardConsents,
  createBoardConsent,
  parseBoardConsent,
  soleControl,
  signBoardConsent,
  verifyBoardConsent,
  type BoardConsentDraft,
} from './board-consent';
import { shortId } from '../format';

const mac = Wallet.createRandom();
const phone = Wallet.createRandom();
const network = { chainId: 31_337, registry: '0x' + 'a1'.repeat(20) };
const device = { ...network, signerId: phone.address };
const directors = [mac, phone].map(({ address }) => ({ address, weight: '1' }));
const draft: BoardConsentDraft = { ...network, name: ' Studio ', signerId: mac.address, directors, thresholdText: '2' };

describe('Testnet board seat consent', () => {
  test('the first entity key is scoped to the approved registration and stable across retries', () => {
    const source = '0x' + '57'.repeat(64);
    const registration = createBoardConsent(draft);
    const seed = deriveInitialBoardSeed(source, registration);
    expect(isHexString(seed, 64)).toBe(true);
    expect(seed).not.toBe(source);
    expect(seed).toBe(deriveInitialBoardSeed(source, createBoardConsent({ ...draft, name: 'Studio' })));
    expect(JSON.stringify(createBoardConsent(draft))).not.toContain(seed.slice(2));
    expect(() => deriveInitialBoardSeed('not-a-seed', registration)).toThrow();
    expect(deriveInitialBoardSeed('0x' + '58'.repeat(64), registration)).not.toBe(seed);
    for (const change of [
      { name: 'Other studio' },
      { registry: '0x' + 'f1'.repeat(20) },
      { chainId: 31_338 },
      { threshold: 1 },
      { members: registration.members.toReversed() },
      { members: registration.members.map(seat => ({ ...seat, weight: 2 })) },
    ])
      expect(deriveInitialBoardSeed(source, { ...registration, ...change })).not.toBe(seed);
  });

  test('single and shared registrations keep distinct, stable v1 import bytes', () => {
    const source = '0x' + '57'.repeat(64);
    const seats = ['11', '22'].map(byte => ({ name: '0x' + byte.repeat(20), weight: 1 }));
    for (const [threshold, digest] of [
      [1, '0xe11a3eb26147c7b7c90532b16bd296524ea5bf21596d0da66f9a3ab966870610'],
      [2, '0x57b9f06902ef653484627c74607c1c83f72b49bbbfbe681aeab2f6d49ab33625'],
    ] as const) {
      const initial = { ...network, name: 'Studio', members: seats.slice(0, threshold), threshold };
      const key = deriveInitialBoardSeed(source, initial);
      expect(key).not.toBe(source);
      expect(keccak256(key)).toBe(digest);
      // Classic preserved surrounding whitespace in the original registration intent.
      expect(deriveInitialBoardSeed(source, { ...initial, name: ' Studio ' })).not.toBe(key);
      for (const invalid of [{ chainId: 0 }, { registry: ZeroAddress }, { name: ' ' }, { name: 'a\u202E' }]) {
        expect(() => deriveInitialBoardSeed(source, { ...initial, ...invalid })).toThrow();
      }
    }
  });

  test('a phone approves the exact board and the Mac validates the signature before submission', async () => {
    const request = createBoardConsent(draft);
    expect(request.name).toBe('Studio');
    expect(isHexString(request.nonce, 32)).toBe(true);
    expect(request.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
    const decoded = parseBoardConsent(JSON.stringify(request), device);
    expect(decoded).toEqual(request);
    const signature = await signBoardConsent(decoded, device, phone);
    expect(isHexString(signature, 65)).toBe(true);
    expect(verifyBoardConsent(request, draft, signature)).toBe(phone.address.toLowerCase());
    expect(() => assertBoardConsents(request, draft, [signature])).not.toThrow();
    expect(() => assertBoardConsents(request, draft, [])).toThrow(/Every invited/);
    expect(() => assertBoardConsents(request, draft, [signature, signature])).toThrow(/Every invited/);
  });

  test('rejects replay after a change of domain, registration details, nonce or deadline', async () => {
    const request = createBoardConsent(draft);
    const signature = await signBoardConsent(request, device, phone);
    const fresh = createBoardConsent(draft);
    expect(request.nonce).not.toBe(fresh.nonce);
    for (const changed of [fresh, { ...request, expiresAt: request.expiresAt - 1 }]) {
      expect(() => assertBoardConsents(changed, draft, [signature])).toThrow();
    }
    for (const change of [
      { name: 'Another studio' },
      { registry: '0x' + 'ff'.repeat(20) },
      { chainId: 31_338 },
      { directors: [...directors].reverse(), signerId: phone.address },
      { directors: directors.map((seat, i) => ({ ...seat, weight: String(i + 1) })) },
    ]) {
      const next = { ...draft, ...change };
      // Even a new, internally consistent pair of draft and request cannot reuse this signature.
      const changed = { ...createBoardConsent(next), nonce: request.nonce, expiresAt: request.expiresAt };
      expect(() => verifyBoardConsent(request, next, signature)).toThrow();
      expect(() => verifyBoardConsent(changed, next, signature)).toThrow();
    }
  });

  test('only the invited signer on the selected testnet and contract may consent', async () => {
    const request = createBoardConsent(draft);
    for (const change of [
      { signerId: mac.address },
      { signerId: network.registry },
      { registry: '0x' + 'ff'.repeat(20) },
      { chainId: 31_338 },
    ]) {
      const other = { ...device, ...change };
      expect(() => parseBoardConsent(JSON.stringify(request), other)).toThrow();
      await expect(signBoardConsent(request, other, phone)).rejects.toThrow();
    }
    await expect(signBoardConsent(request, device, mac)).rejects.toThrow(/Unlock/);
    const personal = await phone.signMessage(JSON.stringify(request));
    expect(() => verifyBoardConsent(request, draft, personal)).toThrow();
    expect(() => verifyBoardConsent(request, draft, '0x')).toThrow(/signature/);
    expect(() => verifyBoardConsent(request, draft, '0x' + '00'.repeat(65))).toThrow(/signature/);
    expect(() => createBoardConsent({ ...draft, signerId: phone.address })).toThrow(/first/);
    expect(() => createBoardConsent({ ...draft, registry: ZeroAddress })).toThrow(/address/);
    expect(() => createBoardConsent({ ...draft, directors: directors.slice(0, 1) })).toThrow(/another/);
    for (const chainId of [1, 3_448_148_188]) {
      expect(() => createBoardConsent({ ...draft, chainId })).toThrow(/network/);
      expect(() => parseBoardConsent(JSON.stringify({ ...request, chainId }), { ...device, chainId })).toThrow(
        /network/,
      );
    }
  });

  test('the phone rejects malformed, ambiguous or unrelated requests and invalid board weights', () => {
    const request = createBoardConsent(draft);
    const [first, second] = request.members;
    for (const invalid of [
      '',
      '[',
      'null',
      '0'.repeat(4097),
      ...[
        { action: 'Transfer' },
        { version: 0 },
        { to: network.registry },
        { nonce: '0x01' },
        { threshold: 3 },
        { threshold: '2' },
        { name: ' ' },
        { name: 'a'.repeat(257) },
        { name: 'abc\u202E' },
        { members: [] },
        { members: [first, first] },
        { members: [first, null] },
        { members: [first, { ...second, transfer: true }] },
        ...[0, -1, 1.1, 65536, '1', true].map(weight => ({ members: [first, { ...second, weight }] })),
      ].map(change => JSON.stringify({ ...request, ...change })),
    ])
      expect(() => parseBoardConsent(invalid, device)).toThrow();
  });

  test('a phone up to 30 seconds behind can sign without extending the creator deadline', async () => {
    const request = { ...createBoardConsent(draft), expiresAt: Date.now() + 620_000 };
    const reviewed = parseBoardConsent(JSON.stringify(request), device);
    const signature = await signBoardConsent(reviewed, device, phone);
    expect(reviewed.expiresAt).toBe(request.expiresAt);
    expect(() => assertBoardConsents(request, draft, [signature])).toThrow(/clock/);
    const ahead = { ...request, expiresAt: Date.now() + 640_000 };
    expect(() => parseBoardConsent(JSON.stringify(ahead), device)).toThrow(/clock/);
  });

  test('both signing and submission revalidate the expiry independently', async () => {
    const request = createBoardConsent(draft);
    const signature = await signBoardConsent(request, device, phone);
    for (const expiresAt of [Date.now() - 1, Date.now() + 700_000, Date.now() + 1000.5]) {
      const stale = { ...request, expiresAt };
      expect(() => parseBoardConsent(JSON.stringify(stale), device)).toThrow(/expired/);
      await expect(signBoardConsent(stale, device, phone)).rejects.toThrow(/expired/);
      expect(() => assertBoardConsents(stale, draft, [signature])).toThrow(/expired/);
    }
  });

  test('the owner may let one signer decide alone, and everybody reads it before they sign', async () => {
    const guests = [phone, Wallet.createRandom(), Wallet.createRandom()];
    const short = (wallet: { address: string }) => shortId(wallet.address.toLowerCase());
    const form = async (invited: typeof guests, thresholdText: string, weights: string[] = []) => {
      const seats = [mac, ...invited].map(({ address }, index) => ({ address, weight: weights[index] ?? '1' }));
      const next = { ...draft, directors: seats, thresholdText };
      const request = createBoardConsent(next);
      const signatures = await Promise.all(invited.map(guest => {
        const context = { ...network, signerId: guest.address };
        return signBoardConsent(parseBoardConsent(JSON.stringify(request), context), context, guest);
      }));
      expect(() => assertBoardConsents(request, next, signatures)).not.toThrow();
      return { creator: soleControl(request, mac.address), guest: soleControl(request, phone.address) };
    };
    expect(await form([phone], '1')).toEqual({
      creator: `You alone can move this company's money, and so can ${short(phone)}.`,
      guest: `You alone can move this company's money, and so can ${short(mac)}.`,
    });
    expect((await form(guests, '1')).creator).toBe("You alone can move this company's money, and so can each of 3 other signers.");
    expect((await form([phone], '2', ['2', '1'])).creator).toBe("You alone can move this company's money.");
    expect((await form([phone], '2', ['1', '2'])).creator).toBe(`${short(phone)} alone can move this company's money.`);
    expect(await form([phone], '2')).toEqual({ creator: null, guest: null });
    expect(soleControl({ members: [{ name: mac.address.toLowerCase(), weight: 1 }], threshold: 1 }, mac.address)).toBeNull();
  });

  test('weighted boards require each other seat exactly once', async () => {
    const third = Wallet.createRandom();
    const proposer = { address: mac.address, weight: '3' };
    const weighted = {
      ...draft,
      directors: [proposer, { address: phone.address, weight: '1' }, { address: third.address, weight: '1' }],
      thresholdText: '4',
    };
    const request = createBoardConsent(weighted);
    const a = await signBoardConsent(request, device, phone);
    const b = await signBoardConsent(request, { ...device, signerId: third.address }, third);
    expect(() => assertBoardConsents(request, weighted, [a])).toThrow(/Every invited/);
    expect(() => assertBoardConsents(request, weighted, [a, a])).toThrow(/distinct/);
    expect(() => assertBoardConsents(request, weighted, [b, a])).not.toThrow();
    const higher = { ...weighted, thresholdText: '5' };
    const raised = { ...request, threshold: 5 };
    expect(() => assertBoardConsents(raised, higher, [b, a])).toThrow();

    // Even if both invited keys and their weights match, moving a seat changes what they approved.
    const reordered = { ...weighted, directors: [proposer, ...weighted.directors.slice(1).reverse()] };
    const changed = { ...createBoardConsent(reordered), nonce: request.nonce, expiresAt: request.expiresAt };
    expect(() => assertBoardConsents(changed, reordered, [a, b])).toThrow();
  });
});
