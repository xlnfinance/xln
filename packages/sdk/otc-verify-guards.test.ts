import { describe, expect, test } from 'bun:test';
import {
  buildOtcAcceptMessage,
  createOtcFirmQuote,
  signOtcAccept,
  verifyOtcAccept,
} from './otc';

const ALICE = `0x${'11'.repeat(32)}`;
const MAKER = `0x${'22'.repeat(32)}`;
const sign = (msg: string) => `sig:${ALICE}:${msg.length}`;
const verify = (msg: string, sig: string, signer: string) => sig === `sig:${signer}:${msg.length}`;

const makeQuote = () =>
  createOtcFirmQuote({
    quoteId: 'q-otc-sec-1',
    requestId: 'req-otc-sec-1',
    makerEntityId: MAKER,
    takerEntityId: ALICE,
    sourceJurisdictionId: 'tron-mainnet',
    targetJurisdictionId: 'ethereum-mainnet',
    sellTokenId: 2,
    buyTokenId: 1,
    sellAmountMinor: 10_000_000n,
    buyAmountMinor: 9_990_000n,
    feeBps: 5n,
    issuedAtMs: 1_735_000_001_000,
    expiresAtMs: 1_735_000_031_000,
  });

describe('OTC accept verification security guards', () => {
  test('rejects NaN / non-positive acceptedAtMs expiry bypass in verifyOtcAccept', async () => {
    const quote = await makeQuote();
    for (const badTs of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const base = {
        clientOrderId: 'ord-sec-001',
        quoteId: quote.quoteId,
        quoteDigest: quote.quoteDigest,
        takerEntityId: quote.takerEntityId,
        makerEntityId: quote.makerEntityId,
        minReceiveMinor: 9_990_000n,
        acceptedAtMs: badTs,
      };
      const message = buildOtcAcceptMessage(base);
      const accept = { ...base, message, signature: sign(message) };
      await expect(verifyOtcAccept({ quote, accept, verify })).rejects.toThrow(
        'XLN_SDK_OTC_ACCEPTED_AT_INVALID',
      );
    }
  });

  test('rejects acceptedAtMs earlier than quote.issuedAtMs in signOtcAccept and verifyOtcAccept', async () => {
    const quote = await makeQuote();
    await expect(
      signOtcAccept({
        quote,
        clientOrderId: 'ord-early-1',
        minReceiveMinor: 9_990_000n,
        acceptedAtMs: quote.issuedAtMs - 1,
        sign,
      }),
    ).rejects.toThrow('XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE');

    const base = {
      clientOrderId: 'ord-early-2',
      quoteId: quote.quoteId,
      quoteDigest: quote.quoteDigest,
      takerEntityId: quote.takerEntityId,
      makerEntityId: quote.makerEntityId,
      minReceiveMinor: 9_990_000n,
      acceptedAtMs: quote.issuedAtMs - 1,
    };
    const message = buildOtcAcceptMessage(base);
    await expect(
      verifyOtcAccept({ quote, accept: { ...base, message, signature: sign(message) }, verify }),
    ).rejects.toThrow('XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE');
  });

  test('rejects delimiter-injected clientOrderId and empty signature in verifyOtcAccept', async () => {
    const quote = await makeQuote();
    const badOrder = {
      clientOrderId: 'ord|injected',
      quoteId: quote.quoteId,
      quoteDigest: quote.quoteDigest,
      takerEntityId: quote.takerEntityId,
      makerEntityId: quote.makerEntityId,
      minReceiveMinor: 9_990_000n,
      acceptedAtMs: quote.issuedAtMs + 500,
    };
    const badMsg = buildOtcAcceptMessage(badOrder);
    await expect(
      verifyOtcAccept({ quote, accept: { ...badOrder, message: badMsg, signature: sign(badMsg) }, verify }),
    ).rejects.toThrow('XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID');

    const validAccept = await signOtcAccept({
      quote,
      clientOrderId: 'ord-valid-1',
      minReceiveMinor: 9_990_000n,
      acceptedAtMs: quote.issuedAtMs + 500,
      sign,
    });
    await expect(
      verifyOtcAccept({ quote, accept: { ...validAccept, signature: '   ' }, verify: () => true }),
    ).rejects.toThrow('XLN_SDK_OTC_SIGNATURE_EMPTY');
    await verifyOtcAccept({ quote, accept: validAccept, verify });
  });
});
