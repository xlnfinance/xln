import { describe, expect, test } from 'bun:test';

import {
  ENTITY_REGISTRY_ACTION_KIND,
  encodeCancelEntityRegistryActionHankoPayload,
} from '../../../../hanko/onchain-domain';
import { watchtowerMinSequenceRevokingAll } from '../../../../node/watchtower/store/appointments';

const DOMAIN = {
  chainId: 8453,
  entityRegistryAddress: '0x6666666666666666666666666666666666666666',
  boardEpoch: 11,
} as const;

describe('watchtower appointment fence (EntityRegistry.setWatchtowerMinSequence)', () => {
  test('action kinds 2 and 3 are cancellable on the shared entity action lane', () => {
    expect(ENTITY_REGISTRY_ACTION_KIND.watchtowerMinSequence).toBe(2);
    expect(ENTITY_REGISTRY_ACTION_KIND.watchtowerPairMinSequence).toBe(3);
    const cancelledActionHash = `0x${'ab'.repeat(32)}`;
    expect(() => encodeCancelEntityRegistryActionHankoPayload(DOMAIN, {
      entityNumber: 42,
      actionNonce: 4,
      cancelledActionHash,
      cancelledActionKind: 2,
    })).not.toThrow();
    expect(() => encodeCancelEntityRegistryActionHankoPayload(DOMAIN, {
      entityNumber: 42,
      actionNonce: 4,
      cancelledActionHash,
      cancelledActionKind: 3,
    })).not.toThrow();
    expect(() => encodeCancelEntityRegistryActionHankoPayload(DOMAIN, {
      entityNumber: 42,
      actionNonce: 4,
      cancelledActionHash,
      cancelledActionKind: 4,
    })).toThrow('INVALID_HANKO_CANCELLED_ACTION_KIND:4');
  });

  test('revoking minimum is one above the highest stored appointment sequence', () => {
    expect(watchtowerMinSequenceRevokingAll([])).toBe(1n);
    expect(watchtowerMinSequenceRevokingAll([
      { lastResortPayload: { appointmentSequence: 4 } as never },
      { lastResortPayload: { appointmentSequence: 9 } as never },
      { lastResortPayload: undefined as never },
    ])).toBe(10n);
  });
});
