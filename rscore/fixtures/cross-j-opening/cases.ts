import { createHash } from 'node:crypto';

import { encodeAccountStateValue } from '../../../core/account/commitment/state-root';
import { createDefaultDelta } from '../../../core/account/state/delta';
import {
  canonicalAccountTxForFrameHash,
  computeFrameHash,
} from '../../../core/account/consensus/frame/hash';
import { accountHasProposableMempool } from '../../../core/entity/consensus/account/mempool-eligibility';
import { selectCrossJOpeningAccountProposalTxs } from '../../../core/entity/transition/cross-j-proposer-materialization';
import type { EntityState } from '../../../core/entity/types';
import type { ValidatorJHistory } from '../../../core/types/jurisdiction-events';
import type { AccountFrame, AccountReplica, AccountTx } from '../../../core/types/account';
import type { CrossJurisdictionSwapRoute } from '../../../core/types/cross-jurisdiction';
import type { RuntimeReplica } from '../../../core/runtime/types';
import { createEmptyEnv } from '../../../core/runtime';
import { openWritableEntityAccounts } from '../../../core/__tests__/helpers/cross-j';
import {
  addReplica,
  addr,
  entity,
  makeJurisdiction,
  makeState,
  getTestAccountForWrite,
  makeAccount,
  putTestAccountDelta,
  secret,
} from '../../../core/__tests__/helpers/cross-j';

export type CrossJOpeningRole = 'source-user' | 'source-hub' | 'target-hub' | 'target-user';
/** The route of an order `ghost` is already gone; an id ending in `-other` belongs to a second target user, in `-second` to a second source user. */
export type CrossJOpeningTxLabel =
  `pull:${string}` | `offer:${string}` | `close:${string}` | 'ordinary' | 'submit';

export type CrossJOpeningVectorSpec = Readonly<{
  name: string;
  localRole: CrossJOpeningRole;
  localMempool: readonly CrossJOpeningTxLabel[];
  siblingMempool: readonly CrossJOpeningTxLabel[];
  siblingPending?: readonly CrossJOpeningTxLabel[];
  /** What the payer of the leg can still lock; without it the Account has no row for the token. */
  localRoom?: number;
  siblingRoom?: number;
  /** Both sides signed a settlement: only its submission may still touch the Account. */
  localFrozen?: true;
  siblingFrozen?: true;
  /** The sibling Entity still has a scanned chain event to apply. */
  siblingEvent?: true;
  siblingDisputed?: true;
  /** What the source Hub froze in its Account with the second source user. */
  secondPending?: readonly CrossJOpeningTxLabel[];
}>;

export type CrossJOpeningVectorResult = Readonly<{
  kind: 'ordinary' | 'wait' | 'selected';
  selected: readonly CrossJOpeningTxLabel[];
  selectedTxDigests: readonly string[];
  /** The Account wakes its Entity: something selected can really go. */
  work: boolean;
  frameHash?: string;
}>;

const SOURCE_USER = entity('11');
const SOURCE_HUB = entity('22');
const TARGET_HUB = entity('33');
const TARGET_USER = entity('44');
const OTHER_TARGET_USER = entity('45');
const SECOND_SOURCE_USER = entity('12');
const SOURCE_USER_SIGNER = addr('51');
const SOURCE_HUB_SIGNER = addr('52');
const TARGET_HUB_SIGNER = addr('53');
const TARGET_USER_SIGNER = addr('54');

const ROLES = {
  'source-user': {
    entityId: SOURCE_USER,
    signerId: SOURCE_USER_SIGNER,
    accountId: SOURCE_HUB,
    siblingRole: 'target-user' as const,
  },
  'source-hub': {
    entityId: SOURCE_HUB,
    signerId: SOURCE_HUB_SIGNER,
    accountId: SOURCE_USER,
    siblingRole: 'target-hub' as const,
  },
  'target-hub': {
    entityId: TARGET_HUB,
    signerId: TARGET_HUB_SIGNER,
    accountId: TARGET_USER,
    siblingRole: 'source-hub' as const,
  },
  'target-user': {
    entityId: TARGET_USER,
    signerId: TARGET_USER_SIGNER,
    accountId: TARGET_HUB,
    siblingRole: 'source-user' as const,
  },
} satisfies Record<CrossJOpeningRole, {
  entityId: string;
  signerId: string;
  accountId: string;
  siblingRole: CrossJOpeningRole;
}>;

const orderByte = (orderId: string): string => {
  const byte = createHash('sha256').update(orderId).digest('hex').slice(0, 2);
  return secret(byte);
};

/** An order whose id ends in `-big` needs a hundred times the room. */
const scaled = (orderId: string, amount: bigint): bigint => orderId.endsWith('-big') ? amount * 100n : amount;

const sourceUserOf = (orderId: string): string => orderId.endsWith('-second') ? SECOND_SOURCE_USER : SOURCE_USER;

const route = (orderId: string): CrossJurisdictionSwapRoute => ({
  orderId,
  routeHash: orderByte(`route:${orderId}`),
  makerEntityId: sourceUserOf(orderId),
  hubEntityId: SOURCE_HUB,
  sourceSignerId: SOURCE_USER_SIGNER,
  sourceHubSignerId: SOURCE_HUB_SIGNER,
  targetHubSignerId: TARGET_HUB_SIGNER,
  targetSignerId: TARGET_USER_SIGNER,
  sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
  source: {
    jurisdiction: `stack:1:${addr('61')}`,
    entityId: sourceUserOf(orderId),
    counterpartyEntityId: SOURCE_HUB,
    tokenId: 1,
    amount: scaled(orderId, 10n),
  },
  target: {
    jurisdiction: `stack:2:${addr('62')}`,
    entityId: TARGET_HUB,
    counterpartyEntityId: orderId.endsWith('-other') ? OTHER_TARGET_USER : TARGET_USER,
    tokenId: 2,
    amount: scaled(orderId, 20n),
  },
  status: 'intent',
  createdAt: 1_000,
  updatedAt: 1_000,
  expiresAt: 61_000,
});

const roleLeg = (role: CrossJOpeningRole): 'source' | 'target' =>
  role === 'source-user' || role === 'source-hub' ? 'source' : 'target';

const txFor = (label: CrossJOpeningTxLabel, role: CrossJOpeningRole): AccountTx => {
  if (label === 'ordinary') return { type: 'swap_cancel_request', data: { offerId: 'ordinary' } };
  if (label === 'submit') return { type: 'settle_transition', data: { kind: 'submit', revision: 1, workspaceHash: secret('74') } };
  const [kind, orderId] = label.split(':') as ['pull' | 'offer' | 'close', string];
  const crossRoute = route(orderId);
  if (kind === 'close') {
    return {
      type: 'cross_pull_close',
      data: {
        pullId: `${orderId}-${roleLeg(role)}`,
        binary: '0x',
        proof: {
          orderId,
          routeHash: crossRoute.routeHash!,
          sourcePullId: `${orderId}-source`,
          targetPullId: `${orderId}-target`,
          fillRatio: 0,
          cumulativeSourceAmount: 0n,
          cumulativeTargetAmount: 0n,
          binaryHash: orderByte(`binary:${orderId}`),
          closeMode: 'pure_cancel',
        },
      },
    };
  }
  if (kind === 'offer') {
    return {
      type: 'swap_offer',
      data: {
        offerId: orderId,
        giveTokenId: 1,
        giveTokenDecimals: 6,
        giveAmount: crossRoute.source.amount,
        wantTokenId: 2,
        wantTokenDecimals: 6,
        wantAmount: crossRoute.target.amount,
        maxFee: 0n,
        minNetReceive: crossRoute.target.amount,
        timeInForce: 0,
        crossJurisdiction: crossRoute,
      },
    };
  }
  const leg = roleLeg(role);
  return {
    type: 'cross_pull_lock',
    data: {
      pullId: `${orderId}-${leg}`,
      tokenId: leg === 'source' ? 1 : 2,
      amount: -crossRoute[leg].amount,
      fullHash: orderByte(`full:${orderId}`),
      partialRoot: orderByte(`partial:${orderId}`),
      crossJurisdiction: { orderId, routeHash: crossRoute.routeHash!, leg },
      crossJurisdictionRoute: crossRoute,
    },
  };
};

const labelFor = (tx: AccountTx): CrossJOpeningTxLabel => {
  if (tx.type === 'cross_pull_lock') return `pull:${tx.data.crossJurisdiction.orderId}`;
  if (tx.type === 'cross_pull_close') return `close:${tx.data.proof.orderId}`;
  if (tx.type === 'swap_offer' && tx.data.crossJurisdiction) {
    return `offer:${tx.data.crossJurisdiction.orderId}`;
  }
  return tx.type === 'settle_transition' ? 'submit' : 'ordinary';
};

const txDigest = (tx: AccountTx): string => `0x${createHash('sha256')
  .update(encodeAccountStateValue(canonicalAccountTxForFrameHash(tx)))
  .digest('hex')}`;

const frameHash = (txs: readonly AccountTx[]): string => computeFrameHash({
  height: 3,
  timestamp: 1_700_000_000_000,
  jHeight: 7,
  accountTxs: [...txs],
  prevFrameHash: secret('71'),
  accountStateRoot: secret('72'),
  stateHash: '',
} satisfies AccountFrame);

const fund = (account: AccountReplica, role: CrossJOpeningRole, room?: number): void => {
  if (room === undefined) return;
  const tokenId = roleLeg(role) === 'source' ? 1 : 2;
  // Every payer here is the left side and owns nothing: its credit line is its room.
  putTestAccountDelta(account, { ...createDefaultDelta(tokenId), leftCreditLimit: BigInt(room) });
};

const freeze = (account: AccountReplica, frozen?: true): void => {
  if (!frozen) return;
  const workspace = { revision: 1, status: 'ready_to_submit', ops: [], executorIsLeft: true, settlementHash: secret('75') };
  account.state.settlementWorkspace = workspace as unknown as NonNullable<typeof account.state.settlementWorkspace>;
};

const buildState = (
  spec: CrossJOpeningVectorSpec,
): { env: RuntimeReplica; state: EntityState; account: AccountReplica } => {
  const local = ROLES[spec.localRole];
  const sibling = ROLES[local.siblingRole];
  const sourceJ = makeJurisdiction('Source', 1, '61', '63');
  const targetJ = makeJurisdiction('Target', 2, '62', '64');
  const localJ = spec.localRole.startsWith('source') ? sourceJ : targetJ;
  const siblingJ = local.siblingRole.startsWith('source') ? sourceJ : targetJ;
  const env = createFixtureRuntime();
  const state = makeState(local.entityId, local.signerId, localJ, local.accountId);
  const siblingState = makeState(
    sibling.entityId,
    sibling.signerId,
    siblingJ,
    sibling.accountId,
  );
  const account = getTestAccountForWrite(state, local.accountId);
  const siblingAccount = getTestAccountForWrite(siblingState, sibling.accountId);
  account.mempool = spec.localMempool.map(label => txFor(label, spec.localRole));
  siblingAccount.mempool = spec.siblingMempool.map(label => txFor(label, local.siblingRole));
  const known = [spec.localMempool, spec.siblingMempool, spec.siblingPending ?? [], spec.secondPending ?? []].flat()
    .map(label => label.split(':')[1]).filter(id => id !== undefined && id !== 'ghost') as string[];
  for (const owner of [state, siblingState]) owner.crossJurisdictionSwaps = new Map(known.map(id => [id, route(id)]));
  const propose = (owner: AccountReplica, labels: readonly CrossJOpeningTxLabel[], role: CrossJOpeningRole): void => {
    owner.pendingFrame = { ...owner.currentFrame, height: 1, accountTxs: labels.map(label => txFor(label, role)), stateHash: secret('73') };
  };
  if (spec.siblingPending) propose(siblingAccount, spec.siblingPending, local.siblingRole);
  if (spec.secondPending) {
    const second = makeAccount(SOURCE_HUB, SECOND_SOURCE_USER, sourceJ);
    propose(second, spec.secondPending, 'source-hub');
    openWritableEntityAccounts(state).set(SECOND_SOURCE_USER, second);
    addReplica(env, state, local.signerId);
  }
  if (spec.siblingDisputed) siblingAccount.status = 'disputed';
  fund(account, spec.localRole, spec.localRoom);
  fund(siblingAccount, local.siblingRole, spec.siblingRoom);
  freeze(account, spec.localFrozen);
  freeze(siblingAccount, spec.siblingFrozen);
  addReplica(env, siblingState, sibling.signerId);
  if (spec.siblingEvent) {
    const jHistory = { scannedThroughHeight: 1, eventBlocks: new Map([[1, {}]]) } as unknown as ValidatorJHistory;
    for (const replica of env.state.eReplicas.values()) replica.jHistory = jHistory;
  }
  return { env, state, account };
};

const createFixtureRuntime = (): RuntimeReplica => {
  // The selector reads only committed sibling Entity replicas; the seed fixes
  // every helper-derived identity without entering the expected projection.
  const env = createEmptyEnv('cross-j-opening-selector-v1');
  env.state.timestamp = 1_000;
  env.quietRuntimeLogs = true;
  return env;
};

export const CROSS_J_OPENING_VECTOR_SPECS: readonly CrossJOpeningVectorSpec[] = [
  {
    name: 'lexical-first-preserves-local-order',
    localRole: 'source-user',
    localMempool: ['pull:b', 'offer:b', 'pull:a', 'offer:a'],
    siblingMempool: ['pull:b', 'pull:a'],
  },
  {
    name: 'ids-that-differ-in-letter-case-are-two-orders',
    localRole: 'source-user',
    localMempool: ['pull:x', 'offer:x', 'pull:X', 'offer:X'],
    siblingMempool: ['pull:x', 'pull:X'],
  },
  {
    name: 'sibling-pending-freezes-order',
    localRole: 'source-user',
    localMempool: ['pull:a', 'offer:a', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:a', 'pull:b'],
    siblingPending: ['pull:b'],
  },
  {
    name: 'missing-reciprocal-waits',
    localRole: 'source-user',
    localMempool: ['pull:a', 'offer:a'],
    siblingMempool: ['pull:other'],
  },
  ...(['source-user', 'source-hub', 'target-hub', 'target-user'] as const).map(localRole => ({
    name: `role-${localRole}`,
    localRole,
    localMempool: ['pull:role'] as const,
    siblingMempool: ['pull:role'] as const,
  })),
  {
    name: 'spent-local-room-skips-to-the-next-order',
    localRole: 'source-hub',
    localMempool: ['pull:a-big', 'offer:a-big', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:a-big', 'pull:b'],
    localRoom: 999,
    siblingRoom: 2_000,
  },
  {
    name: 'spent-sibling-room-skips-to-the-next-order',
    localRole: 'source-hub',
    localMempool: ['pull:a-big', 'offer:a-big', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:a-big', 'pull:b'],
    localRoom: 1_000,
    siblingRoom: 1_999,
  },
  {
    name: 'exact-room-on-both-siblings-fits',
    localRole: 'source-hub',
    localMempool: ['pull:a-big', 'offer:a-big', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:a-big', 'pull:b'],
    localRoom: 1_000,
    siblingRoom: 2_000,
  },
  {
    name: 'sibling-pending-without-local-room-waits',
    localRole: 'source-hub',
    localMempool: ['pull:a-big', 'offer:a-big', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:b'],
    siblingPending: ['pull:a-big'],
    localRoom: 999,
  },
  {
    name: 'waiting-opening-lets-other-work-go',
    localRole: 'source-hub',
    localMempool: ['pull:a-big', 'ordinary', 'offer:a-big'],
    siblingMempool: ['pull:a-big'],
    localRoom: 999,
  },
  {
    name: 'settlement-submission-goes-before-the-opening-it-freezes',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a', 'submit'],
    siblingMempool: ['pull:a'],
    localFrozen: true,
  },
  {
    name: 'frozen-sibling-holds-the-opening',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a'],
    siblingMempool: ['pull:a'],
    siblingFrozen: true,
  },
  {
    name: 'sibling-pending-against-a-frozen-account-waits',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a'],
    siblingMempool: [],
    siblingPending: ['pull:a'],
    localFrozen: true,
  },
  {
    name: 'sibling-event-holds-the-opening',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a'],
    siblingMempool: ['pull:a'],
    siblingEvent: true,
  },
  {
    name: 'a-started-pair-is-completed-despite-a-sibling-event',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a'],
    siblingMempool: [],
    siblingPending: ['pull:a'],
    siblingEvent: true,
  },
  {
    name: 'closes-queued-on-both-sides-go-together',
    localRole: 'source-hub',
    localMempool: ['close:a', 'ordinary', 'close:b'],
    siblingMempool: ['close:b', 'close:a', 'close:c'],
  },
  {
    name: 'closes-frozen-by-the-sibling-go-first-and-alone',
    localRole: 'source-hub',
    localMempool: ['close:c', 'close:a', 'ordinary', 'close:b'],
    siblingMempool: ['close:c'],
    siblingPending: ['close:a', 'close:b'],
  },
  {
    name: 'a-close-waits-for-the-one-its-sibling-froze',
    localRole: 'target-hub',
    localMempool: ['close:b'],
    siblingMempool: ['close:b'],
    siblingPending: ['close:a'],
  },
  {
    name: 'a-waiting-close-lets-other-work-go',
    localRole: 'target-hub',
    localMempool: ['close:b', 'ordinary'],
    siblingMempool: ['close:b'],
    siblingPending: ['close:a', 'close:b'],
  },
  {
    name: 'a-close-waits-until-its-sibling-queues-it-too',
    localRole: 'source-hub',
    localMempool: ['close:a', 'close:b'],
    siblingMempool: ['close:b'],
  },
  {
    name: 'one-frame-carries-the-closes-of-one-sibling',
    localRole: 'source-hub',
    localMempool: ['close:a', 'close:b-other', 'close:c'],
    siblingMempool: ['close:a', 'close:c'],
  },
  {
    name: 'a-close-for-a-missing-sibling-account-waits',
    localRole: 'source-hub',
    localMempool: ['close:b-other', 'ordinary'],
    siblingMempool: [],
  },
  {
    name: 'a-close-whose-route-is-gone-waits-for-nobody',
    localRole: 'source-hub',
    localMempool: ['close:ghost', 'close:b'],
    siblingMempool: [],
    siblingPending: ['close:a'],
  },
  {
    name: 'closes-go-before-an-opening-that-could-go',
    localRole: 'source-hub',
    localMempool: ['close:a', 'pull:b', 'offer:b'],
    siblingMempool: ['pull:b', 'close:a'],
  },
  {
    name: 'a-frozen-opening-goes-before-a-close-queued-on-both-sides',
    localRole: 'source-hub',
    localMempool: ['close:a', 'pull:b', 'offer:b'],
    siblingMempool: ['close:a'],
    siblingPending: ['pull:b'],
  },
  {
    name: 'a-frozen-opening-without-room-holds-the-closes-of-its-sibling',
    localRole: 'source-hub',
    localMempool: ['close:a', 'ordinary', 'pull:b-big', 'offer:b-big'],
    siblingMempool: ['close:a'],
    siblingPending: ['pull:b-big'],
    localRoom: 999,
  },
  {
    name: 'a-close-frees-the-room-a-waiting-opening-needs',
    localRole: 'source-hub',
    localMempool: ['pull:b-big', 'offer:b-big', 'close:a', 'close:c'],
    siblingMempool: ['pull:b-big', 'close:c'],
    siblingPending: ['close:a'],
    localRoom: 999,
  },
  {
    name: 'a-signed-settlement-holds-a-free-close',
    localRole: 'source-hub',
    localMempool: ['pull:b', 'offer:b', 'close:a'],
    siblingMempool: ['pull:b', 'close:a'],
    localFrozen: true,
  },
  {
    name: 'a-disputed-sibling-holds-the-close',
    localRole: 'source-hub',
    localMempool: ['close:a'],
    siblingMempool: ['close:a'],
    siblingDisputed: true,
  },
  {
    name: 'a-sibling-event-holds-the-close',
    localRole: 'source-hub',
    localMempool: ['close:a'],
    siblingMempool: ['close:a'],
    siblingEvent: true,
  },
  {
    name: 'a-sibling-that-owes-another-account-an-answer-holds-the-pair',
    localRole: 'source-hub',
    localMempool: ['pull:a', 'offer:a', 'close:b'],
    siblingMempool: ['pull:a', 'close:b', 'close:c-second'],
    secondPending: ['close:c-second'],
  },
  {
    name: 'an-answer-the-sibling-cannot-queue-yet-holds-nothing',
    localRole: 'source-hub',
    localMempool: ['close:b'],
    siblingMempool: ['close:b'],
    secondPending: ['close:c-second'],
  },
];

export const executeCrossJOpeningVector = (
  spec: CrossJOpeningVectorSpec,
): CrossJOpeningVectorResult => {
  const { env, state, account } = buildState(spec);
  const selection = selectCrossJOpeningAccountProposalTxs(env, state, account);
  if (selection === null) return { kind: 'wait', selected: [], selectedTxDigests: [], work: false };
  const work = accountHasProposableMempool(account, selection);
  if (selection === undefined) return { kind: 'ordinary', selected: [], selectedTxDigests: [], work };
  return {
    kind: 'selected',
    work,
    selected: selection.map(labelFor),
    selectedTxDigests: selection.map(txDigest),
    frameHash: frameHash(selection),
  };
};
