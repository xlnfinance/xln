/** A field that a peer writes is refused at the door when it is junk, and never where it is used. */
import { expect, test } from 'bun:test';

import type { AccountInput } from '../../../types/account';
import { assertWireEntityInput } from '../../../runtime/delivery/topology/routing-validation';

// It halted the Hub: the payment context read the address before any signature was checked.
test('the door refuses a frame with a junk contract address', () => {
  const withAddress = (depositoryAddress: string) => assertWireEntityInput({
    entityId: `0x${'22'.repeat(32)}`, signerId: `0x${'33'.repeat(20)}`, entityTxs: [{ type: 'accountInput', data: {
      kind: 'ack', fromEntityId: `0x${'11'.repeat(32)}`, toEntityId: `0x${'22'.repeat(32)}`,
      domain: { chainId: 1, depositoryAddress }, disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      ack: { height: 1, frameHash: `0x${'44'.repeat(32)}` },
    } satisfies AccountInput }],
  }, 'TEST');
  withAddress(`0x${'ab'.repeat(20)}`);
  for (const junk of ['junk', '', `0x${'AB'.repeat(20)}`, `0x${'ab'.repeat(19)}`]) expect(() => withAddress(junk)).toThrow('DEPOSITORY_ADDRESS');
});
