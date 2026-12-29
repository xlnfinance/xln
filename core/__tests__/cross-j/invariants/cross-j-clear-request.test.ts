import { expect, test } from 'bun:test';
import { RESPONSE_SECONDS } from '../../../account/config/dispute-config';
import {
  handleMaterializeCrossJurisdictionClearEntityTx,
  handleRequestCrossJurisdictionClearEntityTx,
} from '../../../entity/tx/handlers/cross-j/clear';
import { assertCrossJurisdictionRouteTokensKnown } from '../../../entity/tx/handlers/cross-j/peer-route';
import { storeCrossJurisdictionRoute } from '../../../entity/tx/handlers/cross-j/route-lifetime';
import { buildCrossJurisdictionPullReveal, deriveCrossJurisdictionPrivateSeed } from '../../../extensions/cross-j';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { getTestAccountForWrite, putTestCrossPull } from '../../helpers/cross-j';
import { CREATED_AT, SEC, buildFixture, expectReject, optionsFor } from './cross-j-order-fixture';

test('only the source can request a clear and repeated requests queue one cancellation', async () => {
  const f = buildFixture('repeated-cancel');
  const route = f.resting('clr-role');
  storeCrossJurisdictionRoute(f.targetUser, route);
  storeCrossJurisdictionRoute(f.targetHub, route);
  await expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.targetUser, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'clr-role', cancelRemainder: true },
  }, f.env, optionsFor(f.env, f.targetUser)), 'CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED');
  await expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.targetHub, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'clr-role', cancelRemainder: true },
  }, f.env, optionsFor(f.env, f.targetHub)), 'CROSS_J_CLEAR_SOURCE_PARTICIPANT_REQUIRED');

  // An intent has no Pull yet. Once a close is queued, a second request has no work.
  storeCrossJurisdictionRoute(f.sourceUser, f.intent('clr-intent'));
  await expectReject(() => handleRequestCrossJurisdictionClearEntityTx(f.sourceUser, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'clr-intent', cancelRemainder: true },
  }, f.env, optionsFor(f.env, f.sourceUser)), 'CROSS_J_CLEAR_INTENT_UNMATERIALIZED');

  storeCrossJurisdictionRoute(f.sourceUser, { ...route, status: 'clearing' });
  putTestCrossPull(getTestAccountForWrite(f.sourceUser, f.sourceHubId), route, 'source');
  const clr = await handleRequestCrossJurisdictionClearEntityTx(f.sourceUser, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'clr-role', cancelRemainder: true },
  }, f.env, optionsFor(f.env, f.sourceUser));
  expect(clr.accountTxs).toEqual([]);

  storeCrossJurisdictionRoute(f.sourceUser, { ...route, status: 'clear_requested' });
  getTestAccountForWrite(f.sourceUser, f.sourceHubId).mempool = [
    { type: 'swap_cancel_request', data: { offerId: 'clr-role' } },
  ];
  const dup = await handleRequestCrossJurisdictionClearEntityTx(f.sourceUser, {
    type: 'requestCrossJurisdictionClear',
    data: { orderId: 'clr-role', cancelRemainder: true },
  }, f.env, optionsFor(f.env, f.sourceUser));
  expect(dup.accountTxs).toEqual([]);

  // A worker may already have staged the cancellation in this frame.
  getTestAccountForWrite(f.sourceUser, f.sourceHubId).mempool = [];
  const prevStage = f.env.accountAuthorityEntityStage;
  f.env.accountAuthorityEntityStage = {
    stagedAccountTxs: (accountId: string) =>
      accountId === f.sourceHubId ? [{ type: 'swap_cancel_request', data: { offerId: 'clr-role' } }] : [],
  } as never;
  try {
    const stagedDup = await handleRequestCrossJurisdictionClearEntityTx(f.sourceUser, {
      type: 'requestCrossJurisdictionClear',
      data: { orderId: 'clr-role', cancelRemainder: true },
    }, f.env, optionsFor(f.env, f.sourceUser));
    expect(stagedDup.accountTxs).toEqual([]);
  } finally {
    f.env.accountAuthorityEntityStage = prevStage;
  }

  // The token ID must be a number even when a string would parse to a known ID.
  const badTokenRoute = {
    ...route,
    source: { ...route.source, tokenId: '1' as unknown as number },
  };
  await expectReject(() => assertCrossJurisdictionRouteTokensKnown(badTokenRoute), 'CROSS_J_TOKEN_METADATA_UNAVAILABLE');
});

test('the source hub defers a reveal during dispute preparation or after the response window', async () => {
  const f = buildFixture('late-source-reveal');
  const base = f.resting('rev-freeze');
  const ratio = 16_384;
  const binary = buildCrossJurisdictionPullReveal(
    base,
    ratio,
    deriveCrossJurisdictionPrivateSeed(f.env.runtimeSeed!, base),
  ).binary;
  const clearingRoute: CrossJurisdictionSwapRoute = {
    ...base,
    status: 'clear_requested',
    fillSeq: 1,
    cumulativeFillRatio: ratio,
    executionSourceAmount: 250_000_000n,
    executionTargetAmount: 225_000_000n,
  };
  storeCrossJurisdictionRoute(f.sourceHub, clearingRoute);
  putTestCrossPull(getTestAccountForWrite(f.sourceHub, f.sourceUserId), base, 'source');

  getTestAccountForWrite(f.sourceHub, f.sourceUserId).status = 'dispute_preparing';
  await expectReject(() => handleMaterializeCrossJurisdictionClearEntityTx(f.sourceHub, {
    type: 'materializeCrossJurisdictionClear',
    data: { orderId: 'rev-freeze', proposerSignerId: f.sourceHubSigner, binary },
  }, f.env, optionsFor(f.env, f.sourceHub)), 'CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE');

  const acc = getTestAccountForWrite(f.sourceHub, f.sourceUserId);
  acc.status = 'disputed';
  acc.activeDispute = {
    disputeStartTimestamp: Math.floor(CREATED_AT / SEC),
    proofNonce: 1n,
    proposerIsLeft: false,
  } as never;
  f.sourceHub.timestamp = CREATED_AT + (RESPONSE_SECONDS + 1) * SEC;
  await expectReject(() => handleMaterializeCrossJurisdictionClearEntityTx(f.sourceHub, {
    type: 'materializeCrossJurisdictionClear',
    data: { orderId: 'rev-freeze', proposerSignerId: f.sourceHubSigner, binary },
  }, f.env, optionsFor(f.env, f.sourceHub)), 'CROSS_J_CLEAR_MATERIALIZE_ACCOUNT_NOT_REVEALABLE');
});
