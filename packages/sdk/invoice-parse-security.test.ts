import { describe, expect, test } from 'bun:test';
import { createInvoiceLink, parseInvoiceLink } from './index';

const ALICE = `0x${'11'.repeat(32)}`;
const PAYLOAD = encodeURIComponent(`${ALICE}?token=1&amount=10`);

describe('parseInvoiceLink security validation', () => {
  test('rejects non-http(s) URI schemes such as javascript:, data:, and file:', () => {
    for (const badUrl of [
      `javascript:alert(1)#pay/${PAYLOAD}`,
      `data:text/html,hi#pay/${PAYLOAD}`,
      `file:///etc/passwd#pay/${PAYLOAD}`,
      `ftp://xln.finance/ui/#pay/${PAYLOAD}`,
    ]) {
      expect(() => parseInvoiceLink(badUrl)).toThrow('XLN_SDK_ORIGIN_PROTOCOL_INVALID');
    }

    const valid = createInvoiceLink({ recipientEntityId: ALICE, tokenId: 1, amount: '10' });
    expect(parseInvoiceLink(valid).recipientEntityId).toBe(ALICE);
  });

  test('rejects control characters (CR/LF/TAB) in jId identically to createInvoiceLink', () => {
    for (const badJid of ['evm-1\nX-Header:1', 'evm-1\rfoo', 'evm-1\tbar']) {
      const link = `xln://pay/${ALICE}?token=1&amount=10&jId=${encodeURIComponent(badJid)}`;
      expect(() => parseInvoiceLink(link)).toThrow('XLN_SDK_JURISDICTION_ID_INVALID');
    }
  });

  test('rejects newline/tab-delimited uid: spoofing in desc when recipientUserId is set', () => {
    for (const badDesc of ['hello\nuid:victim', 'hello\tuid:victim', 'hello\ruid:victim']) {
      const link = `xln://pay/${ALICE}?token=1&amount=10&u=user_1&desc=${encodeURIComponent(badDesc)}`;
      expect(() => parseInvoiceLink(link)).toThrow('XLN_SDK_DESCRIPTION_CONTAINS_UID');
    }
    const clean = `xln://pay/${ALICE}?token=1&amount=10&u=user_1&desc=${encodeURIComponent('normal invoice')}`;
    expect(parseInvoiceLink(clean).recipientUserId).toBe('user_1');
  });
});
