import { expect, test } from 'bun:test';
import { applyEntityTx } from '../../../entity/tx/apply';
import { assertEntityEncryptionKeypair } from '../../../protocol/htlc/multi-recipient';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { createEmptyEnv } from '../../../runtime';
import { entity, makeJurisdiction, makeState } from '../../helpers/cross-j';

test('a chain-event range without block lists reports the range fault, not a TypeError', async () => {
  const state = makeState(entity('01'), entity('66'), makeJurisdiction('range', 31_337, 'a1', 'a2'), entity('02'));
  for (const blocks of [null, [{ blockNumber: 1, events: null }]]) {
    const failure = await applyEntityTx(createEmptyEnv('range-fault'), state, {
      type: 'j_event', data: { baseHeight: 0, scannedThroughHeight: 1, blocks },
    } as never).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FailureDispositionError);
    expect((failure as Error).message).toContain('j_event rejected');
  }
});

test('a missing public key never matches an unknown private key', () => {
  expect(() => assertEntityEncryptionKeypair(undefined as never, `0x${'5a'.repeat(32)}`)).toThrow();
});
