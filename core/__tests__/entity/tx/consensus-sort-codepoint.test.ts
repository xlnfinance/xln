import { describe, expect, test } from 'bun:test';

import { mergeJEventClaimOps } from '../../../entity/tx/j-events-account';
import type { AccountTxTarget } from '../../../entity/tx/handlers/account';

const claim = (accountId: string, jBlockHash: string): AccountTxTarget => ({
  accountId,
  tx: {
    type: 'j_event_claim',
    data: { jHeight: 1, jBlockHash, events: [] },
  },
});

describe('consensus claim order', () => {
  test('orders J-event claims by codepoint, not localeCompare', () => {
    const ops = [claim('é-account', '0xbb'), claim('z-account', '0xaa')];
    mergeJEventClaimOps(ops);
    expect(ops.map(op => op.accountId)).toEqual(['z-account', 'é-account']);
  });
});
