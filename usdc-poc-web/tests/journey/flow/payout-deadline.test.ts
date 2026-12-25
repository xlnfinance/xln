import { HostedError, sessionRequired } from '../../../src/hosted';
import { expect, test } from 'bun:test';
import { expiredPayoutRead, needsBatchReview } from '../../../src/journey/signing/payout-deadline';

test('17-05 cover terms cross the SIWE deadline before any signature request', () => {
  const grant = { status: 'authorized', expiresAt: 1797805760240 };
  const cover = { stage: 'cover', status: 'authorized' } as const;
  expect(expiredPayoutRead('cover', grant, cover, 1797805757778)).toBe(false);
  expect(expiredPayoutRead('cover', grant, cover, 1797805760240)).toBe(true);
  const next = { ...cover, status: 'awaitingAuthorization' } as const;
  expect(expiredPayoutRead('cover', grant, next, 1797805763381)).toBe(true);
  expect(expiredPayoutRead('cover', grant, next, grant.expiresAt - 1)).toBe(false);
  expect(expiredPayoutRead('withdrawal', grant, next, grant.expiresAt)).toBe(false);
  expect(expiredPayoutRead('cover', { status: 'required', expiresAt: null }, next, grant.expiresAt)).toBe(false);
});

test('a prepared target ACK requires a current grant before its DepositoryBatch prompt', () => {
  const grant = { status: 'authorized', expiresAt: 300_000 };
  expect(needsBatchReview('DepositoryBatch', grant, 299_999)).toBe(false);
  expect(needsBatchReview('DepositoryBatch', grant, 300_000)).toBe(true);
  expect(needsBatchReview('DepositoryBatch', { status: 'expired', expiresAt: 300_000 }, 299_999)).toBe(true);
  expect(needsBatchReview('DepositoryBatch', { status: 'required', expiresAt: null }, 300_001)).toBe(true);
  expect(needsBatchReview('DepositoryBatch', { ...grant, expiresAt: 600_000 }, 300_001)).toBe(false);
});

test('a grant expiry cannot block ordinary ACK proofs or certification of an existing transfer', () => {
  const expired = { status: 'expired', expiresAt: 300_000 };
  for (const type of ['EntityFrameCertificate', 'AccountFrameCertificate', 'AccountDisputeProof', undefined])
    expect(needsBatchReview(type, expired, 300_001)).toBe(false);
});

test('only the session code on an unauthorized response triggers reauthentication', () => {
  const expired = new HostedError(401, 'Sign in again', 'HOSTED_WALLET_SESSION_REQUIRED');
  expect(sessionRequired(new HostedError(401, 'HOSTED_WALLET_SESSION_REQUIRED'))).toBe(false);
  expect(sessionRequired(expired)).toBe(true);
  expect(sessionRequired(new HostedError(409, 'Sign in again', expired.code))).toBe(false);
});
