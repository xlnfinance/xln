import type { EntityReadView } from '#lib/components/Entity/core/entity-panel-types.ts';
import type { Profile, XLNModule } from '@xln/core/node/api/public/runtime-module';
import type { SameJurisdictionSwapCommandPlan } from '@xln/core/runtime/swap-cmd/swap-command-plan';

type SameJSwapRuntimeFunctions = Pick<
  XLNModule,
  'deriveSwapNetAuthorization' | 'planSwapCommand'
>;

export type SameJSwapCommandInput = Readonly<{
  committedSourceReplica: EntityReadView;
  source: Readonly<{
    entityId: string;
    signerId: string;
    jurisdiction: string;
  }>;
  hub: Readonly<{
    entityId: string;
    signerId: string;
    profile: Profile | null;
  }>;
  tokens: Readonly<{
    giveTokenId: number;
    giveTokenDecimals: number;
    wantTokenId: number;
    wantTokenDecimals: number;
  }>;
  giveAmount: bigint;
  priceTicks: bigint;
  routeValue: string;
  expectedWantAmount: bigint;
  logicalClock: Readonly<{
    logicalTimestamp: number;
    logicalHeight: number;
  }>;
  expectedNetAuthorization?: Readonly<{
    maxFee: bigint;
    minNetReceive: bigint;
  }> | undefined;
  runtimeFunctions: SameJSwapRuntimeFunctions;
}>;

const requireNetAuthorization = (input: SameJSwapCommandInput) => {
  const derive = input.runtimeFunctions.deriveSwapNetAuthorization;
  const feeBps = input.hub.profile?.metadata?.swapTakerFeeBps;
  if (!derive || !Number.isSafeInteger(feeBps)) throw new Error('SWAP_FEE_POLICY_UNAVAILABLE');
  const authorization = derive(input.expectedWantAmount, Number(feeBps));
  if (
    input.expectedNetAuthorization &&
    (authorization.maxFee > input.expectedNetAuthorization.maxFee ||
      authorization.minNetReceive < input.expectedNetAuthorization.minNetReceive)
  ) {
    throw new Error('Hub swap fee policy changed while preparing order. Review the updated fee and minimum receive before confirming.');
  }
  return authorization;
};

export const planSameJSwapCommand = (
  input: SameJSwapCommandInput,
): SameJurisdictionSwapCommandPlan => {
  const plan = input.runtimeFunctions.planSwapCommand({
    mode: 'same',
    ...input.logicalClock,
    routeValue: input.routeValue,
    ...input.tokens,
    giveAmount: input.giveAmount,
    priceTicks: input.priceTicks,
    ...requireNetAuthorization(input),
    source: {
      entityId: input.source.entityId,
      signerId: input.source.signerId,
      hubEntityId: input.hub.entityId,
      hubSignerId: input.hub.signerId,
      jurisdiction: input.source.jurisdiction,
      account: input.committedSourceReplica.state.accounts.get(input.hub.entityId)?.state ?? null,
    },
    expiresInMs: 24 * 60 * 60 * 1_000,
  });
  if (plan.mode !== 'same') throw new Error('SWAP_COMMAND_SAME_J_PLAN_INVALID');
  return plan;
};
