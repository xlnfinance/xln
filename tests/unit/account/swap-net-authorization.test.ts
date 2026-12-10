import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SwapNetAuthorizationError,
  assertSwapNetAuthorization,
  deriveSwapFillPolicyFee,
  deriveSwapNetAuthorization,
  requantizeSwapNetAuthorization,
} from '../../../core/account/swap/swap-net-authorization';

const validOffer = {
  giveAmount: 1000n,
  wantAmount: 2000n,
  maxFee: 20n,
  minNetReceive: 1980n,
};

test('deriveSwapNetAuthorization rejects non-bigint wantAmount with SwapNetAuthorizationError', () => {
  assert.throws(
    () => deriveSwapNetAuthorization(1000 as unknown as bigint, 50),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_WANT_INVALID',
  );
  assert.throws(
    () => deriveSwapNetAuthorization('1000' as unknown as bigint, 50),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_WANT_INVALID',
  );
});

test('assertSwapNetAuthorization and deriveSwapFillPolicyFee reject non-boolean closesRemainder and null offer', () => {
  assert.throws(
    () => assertSwapNetAuthorization(validOffer, 500n, 1000n, 10n, 'false' as unknown as boolean),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_CLOSES_REMAINDER_INVALID',
  );
  assert.throws(
    () => deriveSwapFillPolicyFee(validOffer, 500n, 1000n, 50, 'false' as unknown as boolean),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_CLOSES_REMAINDER_INVALID',
  );
  assert.throws(
    () => assertSwapNetAuthorization(null as unknown as typeof validOffer, 500n, 1000n, 10n, false),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_OFFER_AMOUNT_INVALID',
  );
});

test('requantizeSwapNetAuthorization rejects non-bigint remainder amounts with SwapNetAuthorizationError', () => {
  assert.throws(
    () => requantizeSwapNetAuthorization(validOffer, 500 as unknown as bigint, 1000n),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_REMAINDER_INVALID',
  );
  assert.throws(
    () => requantizeSwapNetAuthorization(validOffer, 500n, 1000 as unknown as bigint),
    (err: unknown) => err instanceof SwapNetAuthorizationError && err.code === 'SWAP_NET_AUTH_REMAINDER_INVALID',
  );
});

test('valid swap net authorization derivation, assertion, and requantization succeed', () => {
  const auth = deriveSwapNetAuthorization(2000n, 100);
  assert.equal(auth.maxFee, 20n);
  assert.equal(auth.minNetReceive, 1980n);
  assert.doesNotThrow(() => assertSwapNetAuthorization({ giveAmount: 1000n, wantAmount: 2000n, ...auth }, 500n, 1000n, 10n, false));
  const rem = requantizeSwapNetAuthorization({ giveAmount: 1000n, wantAmount: 2000n, ...auth }, 500n, 1000n);
  assert.equal(rem.maxFee, 10n);
  assert.equal(rem.minNetReceive, 990n);
});
