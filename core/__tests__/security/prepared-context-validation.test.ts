import { describe, expect, test } from 'bun:test';
import {
  validateHtlcPreparedInfraContext,
  validatePreparedHtlcBinding,
} from '../../books/pay/prepared-context-validation';
import type { PreparedHtlcEntry } from '../../types/entity/htlc-infra-context';

const H1 = '0x' + '1'.repeat(64);
const H2 = '0x' + '2'.repeat(64);
const H3 = '0x' + '3'.repeat(64);
const H4 = '0x' + '4'.repeat(64);
const H5 = '0x' + '5'.repeat(64);

const makeValidBinding = (overrides: Record<string, unknown> = {}): PreparedHtlcEntry['binding'] => ({
  fromEntityId: H1,
  toEntityId: H2,
  accountFrameHash: H3,
  accountHeight: 1,
  envelopeHash: H4,
  hashlock: H5,
  tokenId: 1,
  amount: 100n,
  timelock: 1_700_000_000_000n,
  revealBeforeHeight: 10,
  domain: {
    chainId: 1,
    depositoryAddress: '0x' + 'a'.repeat(40),
  },
  ...overrides,
} as unknown as PreparedHtlcEntry['binding']);

describe('prepared HTLC context validation hardening', () => {
  test('accepts valid binding and empty prepared context', () => {
    expect(validatePreparedHtlcBinding(makeValidBinding())).toBe(`${H3}:${H5}`);
    expect(() => validateHtlcPreparedInfraContext({ version: 1, entries: [], originated: [] })).not.toThrow();
  });

  test('rejects null or array binding with typed error instead of TypeError', () => {
    expect(() => validatePreparedHtlcBinding(null as unknown as PreparedHtlcEntry['binding'])).toThrow('HTLC_PREPARED_BINDING_FIELDS_INVALID');
    expect(() => validatePreparedHtlcBinding([] as unknown as PreparedHtlcEntry['binding'])).toThrow('HTLC_PREPARED_BINDING_FIELDS_INVALID');
  });

  test('rejects Symbol and null-prototype bytes32 values with typed error instead of TypeError', () => {
    expect(() => validatePreparedHtlcBinding(makeValidBinding({ fromEntityId: Symbol('id') }))).toThrow('HTLC_PREPARED_FROM_ENTITY_INVALID');
    expect(() => validatePreparedHtlcBinding(makeValidBinding({ hashlock: Object.create(null) }))).toThrow('HTLC_PREPARED_HASHLOCK_INVALID');
  });

  test('rejects self-binding where fromEntityId === toEntityId', () => {
    expect(() => validatePreparedHtlcBinding(makeValidBinding({ fromEntityId: H1, toEntityId: H1 }))).toThrow('HTLC_PREPARED_SELF_BINDING_INVALID');
  });

  test('rejects sparse array hole in originated route instead of skipping bytes32 check', () => {
    const sparseRoute: string[] = [H1, H2, H3, H4];
    delete sparseRoute[2];
    const ctx = {
      version: 1,
      entries: [],
      originated: [
        {
          txHash: H1,
          targetEntityId: H4,
          hashlock: H5,
          nextHopEntityId: H2,
          route: sparseRoute,
          tokenId: 1,
          recipientAmount: 100n,
          senderLockAmount: 110n,
          maxSenderDebit: 120n,
          totalFee: 10n,
          timelock: 1_700_000_000_000n,
          deliveryMode: 'instant',
          startedAtMs: 1_700_000_000_000,
          revealBeforeHeight: 10,
          description: '',
          envelope: '0x',
        },
      ],
    };
    expect(() => validateHtlcPreparedInfraContext(ctx)).toThrow('HTLC_PREPARED_ORIGIN_ROUTE_ENTITY_INVALID');
  });
});
