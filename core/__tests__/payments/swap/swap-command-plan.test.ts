import { describe, expect, test } from 'bun:test';

import { assertCrossJurisdictionSwapTargetReady, planSwapCommand } from '../../../runtime/swap-cmd/swap-command-plan';
import {
  prepareSwapOrderForDimensions,
  requantizeRemainingSwapAtPriceForDimensions,
} from '../../../books/swap';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { createDefaultDelta } from '../../../account/state/delta';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { entity, makeAccount, putTestAccountDelta } from '../../helpers/cross-j';

const sourceUser = entity('11');
const sourceHub = entity('22');
const targetUser = entity('33');
const targetHub = entity('44');
const sourceSigner = `0x${'51'.repeat(20)}`;
const sourceHubSigner = `0x${'52'.repeat(20)}`;
const targetSigner = `0x${'53'.repeat(20)}`;
const targetHubSigner = `0x${'54'.repeat(20)}`;
const sourceJurisdiction = `stack:11155111:0x${'61'.repeat(20)}`;
const targetJurisdiction = `stack:728126428:0x${'62'.repeat(20)}`;

const partyRoles = (entityId: string, entityIsHub: boolean, hubEntityId: string, hubIsHub = true) => ({
  entityRoleEvidence: { entityId, isHub: entityIsHub, source: 'committed-profile' as const },
  hubRoleEvidence: { entityId: hubEntityId, isHub: hubIsHub, source: 'verified-gossip-profile' as const },
  committedRoles: new Map([[entityId, entityIsHub]]),
});

const sourceAccount = () => {
  const account = makeAccount(sourceUser, sourceHub);
  const token = account.state.deltas.get(1);
  if (!token) throw new Error('TEST_SOURCE_TOKEN_MISSING');
  putTestAccountDelta(account, { ...token, offdelta: 1_000n });
  return account;
};

const baseInput = () => ({
  logicalTimestamp: 1_700_000_000_000,
  logicalHeight: 42,
  routeValue: `${sourceHub}:${targetHub}`,
  giveTokenId: 1,
  giveTokenDecimals: 6,
  wantTokenId: 3,
  wantTokenDecimals: 6,
  giveAmount: 1_000n,
  priceTicks: 10_000n,
  maxFee: 0n,
  minNetReceive: 1_000n,
  source: {
    entityId: sourceUser,
    signerId: sourceSigner,
    hubEntityId: sourceHub,
    hubSignerId: sourceHubSigner,
    jurisdiction: sourceJurisdiction,
    ...partyRoles(sourceUser, false, sourceHub),
    account: sourceAccount().state,
  },
});

const expectSwapFailure = (run: () => void, disposition: 'reject' | 'retry', code: string): void => {
  let failure: unknown;
  try {
    run();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(FailureDispositionError);
  expect(failure).toMatchObject({ disposition, code });
};

describe('runtime-owned swap command plan', () => {
  test('invalid order terms reject before either wallet can submit a command', () => {
    const base = { ...baseInput(), mode: 'same' as const };
    expectSwapFailure(() => planSwapCommand({ ...base, giveTokenId: 0 }), 'reject', 'SWAP_COMMAND_GIVE_TOKEN_INVALID');
    expectSwapFailure(() => planSwapCommand({ ...base, giveAmount: 0n }), 'reject', 'SWAP_COMMAND_GIVE_AMOUNT_INVALID');
    expectSwapFailure(
      () => planSwapCommand({ ...base, maxFee: 1_000n }),
      'reject',
      'SWAP_COMMAND_NET_AUTHORIZATION_INVALID',
    );
    expectSwapFailure(
      () => planSwapCommand({ ...base, giveAmount: planSwapCommand(base).sourceOutCapacity + 1_000n }),
      'reject',
      'SWAP_COMMAND_SOURCE_CAPACITY_INSUFFICIENT',
    );
  });

  test('rejects unavailable inbound credit instead of treating its empty setup as ready', () => {
    const account = sourceAccount();
    putTestAccountDelta(account, {
      ...createDefaultDelta(3),
      rightCreditLimit: UINT256_MAX,
      rightHold: UINT256_MAX,
    });
    expect(() =>
      planSwapCommand({
        ...baseInput(),
        mode: 'same',
        source: { ...baseInput().source, account: account.state },
      }),
    ).toThrow('SWAP_COMMAND_INBOUND_CREDIT_LIMIT_EXCEEDED');
  });

  test('builds one exact same-j RuntimeInput including capacity setup and offer', () => {
    const account = sourceAccount();
    expect(account.state.deltas.has(3)).toBe(false);
    const plan = planSwapCommand({
      ...baseInput(),
      mode: 'same',
      source: { ...baseInput().source, account: account.state },
    });

    expect(plan.mode).toBe('same');
    expect(plan.preparedOrder).toEqual({
      priceTicks: 10_000n,
      effectiveGive: 1_000n,
      effectiveWant: 1_000n,
      unspentGiveAmount: 0n,
    });
    expect(plan.runtimeInput.entityInputs[0]?.entityTxs).toEqual([
      {
        type: 'extendCredit',
        data: {
          counterpartyEntityId: sourceHub,
          tokenId: 3,
          amount: 1_000n,
        },
      },
      {
        type: 'placeSwapOffer',
        data: {
          offerId: plan.offerId,
          counterpartyEntityId: sourceHub,
          giveTokenId: 1,
          giveTokenDecimals: 6,
          giveAmount: 1_000n,
          wantTokenId: 3,
          wantTokenDecimals: 6,
          wantAmount: 1_000n,
          maxFee: 0n,
          minNetReceive: 1_000n,
          priceTicks: 10_000n,
        },
      },
    ]);
  });

  test('opens a missing cross-j target account with exact credit and returns canonical M1', () => {
    const plan = planSwapCommand({
      ...baseInput(),
      mode: 'cross',
      wantTokenId: 1,
      target: {
        entityId: targetUser,
        signerId: targetSigner,
        hubEntityId: targetHub,
        hubSignerId: targetHubSigner,
        jurisdiction: targetJurisdiction,
        ...partyRoles(targetUser, false, targetHub),
        account: null,
      },
      allowOpenTargetAccount: true,
    });

    expect(plan.mode).toBe('cross');
    expect(plan.targetSetupInput?.entityInputs[0]?.entityTxs).toEqual([
      {
        type: 'openAccount',
        data: {
          targetEntityId: targetHub,
          disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
          tokenId: 1,
          creditAmount: 1_000n,
        },
      },
    ]);
    expect(plan.crossJurisdictionIntent.routeHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(plan.crossJurisdictionIntent.source.amount).toBe(1_000n);
    expect(plan.crossJurisdictionIntent.target.amount).toBe(1_000n);
  });

  test('planner failure emits no command and target readiness blocks M1 until setup exists', () => {
    expect(() =>
      planSwapCommand({
        ...baseInput(),
        mode: 'cross',
        wantTokenId: 1,
        target: {
          entityId: targetUser,
          signerId: targetSigner,
          hubEntityId: targetHub,
          hubSignerId: targetHubSigner,
          jurisdiction: targetJurisdiction,
          ...partyRoles(targetUser, false, targetHub),
          account: null,
        },
        allowOpenTargetAccount: false,
      }),
    ).toThrow('RECEIVE_CAPACITY_ACCOUNT_MISSING');

    const planned = planSwapCommand({
      ...baseInput(),
      mode: 'cross',
      wantTokenId: 1,
      target: {
        entityId: targetUser,
        signerId: targetSigner,
        hubEntityId: targetHub,
        hubSignerId: targetHubSigner,
        jurisdiction: targetJurisdiction,
        ...partyRoles(targetUser, false, targetHub),
        account: null,
      },
      allowOpenTargetAccount: true,
    });
    expect(() => assertCrossJurisdictionSwapTargetReady(planned.crossJurisdictionIntent, null)).toThrow(
      'RECEIVE_CAPACITY_ACCOUNT_MISSING',
    );

    const readyAccount = makeAccount(targetUser, targetHub);
    const targetToken = createDefaultDelta(1);
    targetToken.rightCreditLimit = 1_000n;
    putTestAccountDelta(readyAccount, targetToken);
    expect(() =>
      assertCrossJurisdictionSwapTargetReady(planned.crossJurisdictionIntent, readyAccount.state),
    ).not.toThrow();
    putTestAccountDelta(readyAccount, {
      ...targetToken,
      rightCreditLimit: UINT256_MAX,
      rightHold: UINT256_MAX,
    });
    expectSwapFailure(
      () => assertCrossJurisdictionSwapTargetReady(planned.crossJurisdictionIntent, readyAccount.state),
      'retry',
      'CROSS_J_TARGET_INBOUND_NOT_READY',
    );
    expect(() => assertCrossJurisdictionSwapTargetReady(planned.crossJurisdictionIntent, readyAccount.state)).toThrow(
      'CROSS_J_TARGET_INBOUND_NOT_READY',
    );
  });

  test('uses the committed Hub role for a missing Hub target account', () => {
    const plan = planSwapCommand({
      ...baseInput(),
      mode: 'cross',
      wantTokenId: 1,
      target: {
        entityId: targetUser,
        signerId: targetSigner,
        hubEntityId: targetHub,
        hubSignerId: targetHubSigner,
        jurisdiction: targetJurisdiction,
        ...partyRoles(targetUser, true, targetHub),
        account: null,
      },
      allowOpenTargetAccount: true,
    });
    expect(plan.targetSetupInput?.entityInputs[0]?.entityTxs[0]).toMatchObject({
      type: 'openAccount',
      data: {
        disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
      },
    });
  });

  test('rejects a target advertised as a Hub without a verified Hub role', () => {
    expect(() =>
      planSwapCommand({
        ...baseInput(),
        mode: 'cross',
        wantTokenId: 1,
        target: {
          entityId: targetUser,
          signerId: targetSigner,
          hubEntityId: targetHub,
          hubSignerId: targetHubSigner,
          jurisdiction: targetJurisdiction,
          ...partyRoles(targetUser, false, targetHub, false),
          account: null,
        },
        allowOpenTargetAccount: true,
      }),
    ).toThrow('SWAP_COMMAND_TARGET_PARTY_INVALID');
  });

  test('committed User role vetoes a conflicting remote Hub advertisement', () => {
    expect(() =>
      planSwapCommand({
        ...baseInput(),
        mode: 'cross',
        wantTokenId: 1,
        target: {
          entityId: targetUser,
          signerId: targetSigner,
          hubEntityId: targetHub,
          hubSignerId: targetHubSigner,
          jurisdiction: targetJurisdiction,
          ...partyRoles(targetUser, false, targetHub),
          committedRoles: new Map([
            [targetUser, false],
            [targetHub, false],
          ]),
          account: null,
        },
        allowOpenTargetAccount: true,
      }),
    ).toThrow(`ACCOUNT_ROLE_EVIDENCE_COMMITTED_CONFLICT:${targetHub}`);
  });

  test('cross-J swaps with identical token IDs respect canonical sourceIsBase direction', () => {
    const tronUsdc = { ...sourceAccount(), state: makeAccount(sourceUser, sourceHub).state };
    const token2 = createDefaultDelta(2);
    putTestAccountDelta(
      tronUsdc,
      { ...token2, offdelta: 5_000_000n },
    );

    const buyBase = prepareSwapOrderForDimensions(2, 2, 1_500_000n, 1_000_000n, {
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
      side: 0,
    });
    const sellBase = prepareSwapOrderForDimensions(2, 2, 1_500_000n, 1_000_000n, {
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
      side: 1,
    });
    expect(buyBase?.side).toBe(0);
    expect(sellBase?.side).toBe(1);
    expect(buyBase?.priceTicks).toBe(15_000n);
    expect(sellBase?.priceTicks).toBe(6_667n);

    const requantBuy = requantizeRemainingSwapAtPriceForDimensions(2, 2, 1_000_000n, 10_000n, {
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
      side: 0,
    });
    expect(requantBuy).toEqual({
      effectiveGive: 1_000_000n,
      effectiveWant: 1_000_000n,
      releasedGiveDust: 0n,
    });

    const buyCrossExpected = requantizeRemainingSwapAtPriceForDimensions(2, 2, 2_000_000n, 10_100n, {
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
      side: 0,
    })!;
    expect(buyCrossExpected.effectiveWant).toBeLessThan(buyCrossExpected.effectiveGive);

    const usdcCrossSourceInput = {
      ...baseInput(),
      mode: 'cross' as const,
      giveTokenId: 2,
      wantTokenId: 2,
      giveTokenDecimals: 6,
      wantTokenDecimals: 6,
      giveAmount: 2_000_000n,
      priceTicks: 10_100n,
      minNetReceive: buyCrossExpected.effectiveWant,
      source: {
        ...baseInput().source,
        jurisdiction: targetJurisdiction,
        account: tronUsdc.state,
      },
      target: {
        entityId: targetUser,
        signerId: targetSigner,
        hubEntityId: targetHub,
        hubSignerId: targetHubSigner,
        jurisdiction: sourceJurisdiction,
        ...partyRoles(targetUser, true, targetHub),
        account: null,
      },
      allowOpenTargetAccount: true,
    };
    const crossPlan = planSwapCommand(usdcCrossSourceInput);
    expect(crossPlan.preparedOrder.effectiveGive).toBe(buyCrossExpected.effectiveGive);
    expect(crossPlan.preparedOrder.effectiveWant).toBe(buyCrossExpected.effectiveWant);
  });
});
