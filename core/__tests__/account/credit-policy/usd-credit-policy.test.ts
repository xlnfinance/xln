import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { provisionEntityEncryptionKey } from '../../../entity/auth/crypto';
import { anchoredAmountToUsdMicros } from '../../../jurisdiction/machine/config/usd-reference-rate';
import { getJurisdictionStackId } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { asTokenId } from '../../../protocol/units';
import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { applyAccountInput } from '../../../account/consensus';
import { applyAccountTx } from '../../../account/tx/apply';
import {
  buildPreparedCrossJurisdictionRoute,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../extensions/cross-j';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { proposeAccountFrame } from '../../../account/consensus/proposal/propose';
import type { AccountInputSecurityContext } from '../../../account/consensus/dispute/deadline-policy';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { accountInputPeerRejectionCode } from '../../../account/consensus/result';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import {
  buildWorkerCreditorPolicySnapshot,
  createCreditorPolicyHooks,
  creditorRiskTransitionError,
  decodeWorkerCreditorPolicySnapshot,
  DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  evaluateAccountCreditorPolicy,
  formatCreditorPolicyFingerprint,
  normalizeAccountCreditPolicyRecord,
} from '../../../account/credit-policy';
import { checkAutoRebalance } from '../../../account/tx/handlers/rebalance/request-collateral';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
} from '../../../account/state/candidate-overlay';
import {
  applyCommand,
  createBook,
  createOrderbookExtState,
  DEFAULT_SPREAD_DISTRIBUTION,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
} from '../../../books/swap';
import {
  findCounterpartyCreditPolicyConflict,
  withoutCounterpartyCreditPolicyConflicts,
} from '../../../entity/consensus/proposal/policy';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { applyEntityInput } from '../../../entity/consensus';
import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { computeCanonicalEntityConsensusStateHashCold, computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { applyCommittedCreditRequestFollowup } from '../../../entity/tx/handlers/account/credit-request';
import {
  handleExtendCreditEntityTx,
  handleSetAccountCreditPolicyEntityTx,
} from '../../../entity/tx/handlers/account/lifecycle/admin';
import { validateEntityTx } from '../../../entity/tx-validation';
import { registerSignerKey } from '../../../account/crypto';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { signEntityHashes } from '../../../hanko/signing';
import { hydrateEntityStateFromStorage, projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { validateStorageEntityCoreDocValue } from '../../../node/storage/schema/schema-state-docs';
import { createEmptyEnv } from '../../../runtime';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createJReplica } from '../../../scenarios/harness/boot';
import type { AccountFrame, AccountInput, AccountReplica, AccountTx, Delta } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { HDNodeWallet } from 'ethers';
import { generateLazyEntityId } from '../../../entity/factory';
import { swapResolveTx } from '../../helpers/consensus/swap-resolve';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const THIRD = `0x${'33'.repeat(32)}`;
const DEPOSITORY = `0x${'44'.repeat(20)}`;
const REGISTRY = `0x${'55'.repeat(20)}`;
const USDC_ADDR = `0x${'66'.repeat(20)}`;
const WETH_ADDR = `0x${'77'.repeat(20)}`;
const USDT_ADDR = `0x${'bb'.repeat(20)}`;
const ENC_KEY = `0x${'88'.repeat(32)}`;
const WATCH_SEED = `0x${'99'.repeat(32)}`;
const HANKO = `0x${'aa'.repeat(65)}` as HankoString;

const ONE_USDC = 1_000_000n;
const ONE_WETH = 10n ** 18n;
const ONE_USD = 1_000_000n;
const USD_ANCHORS = [
  { asset: 'USDC' as const, tokenId: 1, address: USDC_ADDR },
  { asset: 'WETH' as const, tokenId: 2, address: WETH_ADDR },
  { asset: 'USDT' as const, tokenId: 3, address: USDT_ADDR },
  { asset: 'SUN' as const, tokenId: 5, address: `0x${'cc'.repeat(20)}` },
];

const makeDelta = (tokenId: number, overrides: Partial<Delta> = {}): Delta => ({
  tokenId,
  collateral: 0n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: 0n,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
  ...overrides,
});

const makeAccount = (
  viewerId: string,
  deltas: readonly Delta[],
  height = 1,
): AccountReplica => {
  const counterparty = viewerId === LEFT ? RIGHT : LEFT;
  const deltaMap = PersistentAccountStateMap.fromEntries(
    'deltas',
    deltas.map(delta => [delta.tokenId, delta]),
  );
  const state: AccountReplica['state'] = {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    domain: { chainId: 31_337, depositoryAddress: DEPOSITORY },
    watchSeed: WATCH_SEED,
    deltas: deltaMap,
    locks: PersistentAccountStateMap.empty('locks'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    pulls: PersistentAccountStateMap.empty('pulls'),
    pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    jNonce: 0,
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
  };
  const frame: AccountFrame = {
    height,
    timestamp: 1_000,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: height === 1 ? 'genesis' : `0x${'cc'.repeat(32)}`,
    accountStateRoot: computeAccountStateRoot(state),
    stateHash: '',
  };
  frame.stateHash = computeFrameHash(frame);
  return {
    state,
    status: 'active',
    mempool: [],
    currentFrame: frame,
    currentHeight: height,
    counterpartyFrameHanko: HANKO,
    rollbackCount: 0,
    proofHeader: { fromEntity: viewerId, toEntity: counterparty, nextProofNonce: 1 },
    pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
    shadow: {
      rebalance: {
        policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
        submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
      },
    },
  };
};

const makeEntityState = (
  entityId: string,
  account: AccountReplica,
  options: {
    timestamp?: number;
    policy?: {
      usdCreditLimitMinor: bigint | null;
      tokenHardLimits?: Record<number, bigint>;
      maxRebalanceFeeBps?: number;
    };
    isHub?: boolean;
    validator?: string;
  } = {},
): EntityState => {
  const counterpartyId = account.state.leftEntity === entityId ? account.state.rightEntity : account.state.leftEntity;
  const timestamp = options.timestamp ?? 1_000;
  const validator = options.validator ?? 'owner';
  return {
    entityId,
    height: 1,
    timestamp,
    nonces: new Map(),
    proposals: new Map(),
    config: {
      mode: 'proposer-based',
      threshold: 1n,
      validators: [validator],
      shares: { [validator]: 1n },
      jurisdiction: {
        name: 'j1',
        address: 'jreplica://j1',
        chainId: 31_337,
        depositoryAddress: DEPOSITORY,
        entityRegistryAddress: REGISTRY,
        usdReferenceTokens: USD_ANCHORS,
      },
    },
    reserves: new Map(),
    accounts: PersistentEntityAccountMap.fromEntries([[counterpartyId, account]], entityId, computeEntityAccountValueHash),
    lastFinalizedJHeight: 0,
    entityEncryptionPublicKey: ENC_KEY,
    profile: { name: 'E', isHub: options.isHub ?? true, avatar: '', bio: '', website: '' },
    paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
    ...(options.policy
      ? {
          accountCreditPolicies: {
            [counterpartyId]: normalizeAccountCreditPolicyRecord(options.policy, timestamp),
          },
        }
      : {}),
  };
};

const withDeltas = (base: AccountReplica, deltas: readonly Delta[]): AccountReplica => ({
  ...base,
  state: {
    ...base.state,
    deltas: PersistentAccountStateMap.fromEntries('deltas', deltas.map(delta => [delta.tokenId, delta])),
  },
});

const workerChecks = (state: EntityState) => {
  const wire = structuredClone(buildWorkerCreditorPolicySnapshot(state));
  const snapshot = decodeWorkerCreditorPolicySnapshot(wire, 'TEST_CREDIT');
  if (!snapshot) throw new Error('Missing worker credit snapshot');
  return createCreditorPolicyHooks({
    entityId: state.entityId, config: { jurisdiction: snapshot }, accountCreditPolicies: snapshot.policies,
  });
};

const installProofJurisdiction = (env: ReturnType<typeof createEmptyEnv>): void => {
  env.state.jReplicas.set('j1', {
    name: 'j1',
    chainId: 31_337,
    contracts: {
      account: `0x${'dd'.repeat(20)}`,
      depository: DEPOSITORY,
      entityRegistry: REGISTRY,
      clauseEvaluator: `0x${'ee'.repeat(20)}`,
    },
    finalizedBlockNumber: 0,
    blockNumber: 0,
  } as never);
};

describe('USD creditor credit policy', () => {
  test('a debt is worth its committed rate, whatever an order book says and however old its orders are', () => {
    const owes = (weth: bigint) => [makeDelta(2, { offdelta: weth, rightCreditLimit: 30n * ONE_WETH })];
    const before = makeAccount(LEFT, owes(0n));
    const state = makeEntityState(LEFT, before, { policy: { usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR } });
    const orderbookExt = createOrderbookExtState({
      entityId: LEFT, name: 'TestBook', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
      referenceTokenId: 1, usdQuoteAuthorityEntityId: LEFT, minTradeSize: 0n,
    });
    orderbookExt.books.set('1/2', applyCommand(createBook({ bucketWidthTicks: 10_000n, maxOrders: 64, stpPolicy: 0 }), {
      kind: 0, ownerId: THIRD, orderId: 'cheap', side: 1, tif: 0, postOnly: false,
      priceTicks: ORDERBOOK_PRICE_SCALE, qtyLots: (50n * ONE_WETH) / getSwapLotScaleForDecimals(18),
    }).state);
    orderbookExt.pairDimensions.set('1/2', { baseTokenDecimals: 18, quoteTokenDecimals: 6 });
    for (const creditor of [state, { ...state, orderbookExt, timestamp: state.timestamp + 92 * 60_000 }]) {
      const judge = (weth: bigint) => creditorRiskTransitionError(creditor, RIGHT, before, withDeltas(before, owes(weth)));
      expect(judge(20n * ONE_WETH)).toBeUndefined();
      expect(judge(20n * ONE_WETH + 1n)).toBe('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=50000000001:limit=50000000000');
    }
  });

  test('worker enforces one USD cap across USDC and WETH and never refuses a repayment', () => {
    const balances = (usdc: bigint, weth: bigint) => [
      makeDelta(1, { offdelta: usdc, rightCreditLimit: 100_000n * ONE_USDC }),
      makeDelta(2, { offdelta: weth, rightCreditLimit: 10n * ONE_WETH }),
    ];
    const initial = makeAccount(LEFT, balances(47_500n * ONE_USDC, 0n));
    const worker = workerChecks(makeEntityState(LEFT, initial, {
      policy: { usdCreditLimitMinor: 50_000n * ONE_USD, maxRebalanceFeeBps: 25 },
    }));
    const cap = withDeltas(initial, balances(47_500n * ONE_USDC, ONE_WETH));
    const excess = withDeltas(initial, balances(47_500n * ONE_USDC + 1n, ONE_WETH));
    expect(worker.resolveMaxRebalanceFeeBps?.(RIGHT)).toBe(25);
    expect(worker.validateLocalCreditorRisk?.(initial, cap)).toBeUndefined();
    expect(worker.validateLocalCreditorRisk?.(initial, excess)).toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
    expect(worker.validateLocalCreditorRisk?.(excess, cap)).toBeUndefined();
  });

  test('every debt is rounded up on its own', () => {
    const owes = (amount: bigint) => [2, 5].map(tokenId => makeDelta(tokenId, { offdelta: amount, rightCreditLimit: ONE_WETH }));
    const before = makeAccount(LEFT, owes(0n));
    const judge = (usdCreditLimitMinor: bigint) => creditorRiskTransitionError(
      makeEntityState(LEFT, before, { policy: { usdCreditLimitMinor } }), RIGHT, before, withDeltas(before, owes(1n)),
    );
    // One wei of WETH and one of SUN are far less than a micro-dollar together, and two apart.
    expect(judge(2n)).toBeUndefined();
    expect(judge(1n)).toBe('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=2:limit=1');
  });

  test('the largest signed amount is valued exactly', () => {
    const weth = { kind: 'anchored', tokenId: asTokenId(2), decimals: 18, usdMicros: 2_500_000_000n } as const;
    expect(anchoredAmountToUsdMicros(weth, 2n ** 255n - 1n))
      .toBe(144740111546645244279463731260859884816587480832050705049321980009892n);
  });

  // The handlers bound such a debt by the units signed for its token, see the proposal test below.
  test('a token without a rate takes no part in the USD cap', () => {
    // The built-in catalog has a rate for id 4. This network committed none.
    const SHARE = 4;
    const owes = (usdc: bigint, shares: bigint) => [
      makeDelta(1, { offdelta: usdc, rightCreditLimit: 1_000n * ONE_USDC }),
      makeDelta(SHARE, { offdelta: shares, rightCreditLimit: 1_000n }),
    ];
    const none = makeAccount(LEFT, owes(0n, 0n));
    const at = (usdc: bigint, shares: bigint) => withDeltas(none, owes(usdc, shares));
    const state = makeEntityState(LEFT, none, { policy: { usdCreditLimitMinor: 100n * ONE_USD } });
    const judge = (before: AccountReplica, after: AccountReplica) => creditorRiskTransitionError(state, RIGHT, before, after);
    expect(judge(none, at(100n * ONE_USDC, 1_000n))).toBeUndefined();
    expect(judge(none, at(100n * ONE_USDC + 1n, 1_000n)))
      .toBe('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=100000001:limit=100000000');
    // While the USD debt is above the cap, nothing new is lent, in any token.
    expect(judge(at(101n * ONE_USDC, 0n), at(101n * ONE_USDC, 1n))).toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
    // Exactly at the cap it still is.
    expect(evaluateAccountCreditorPolicy(state, RIGHT, at(100n * ONE_USDC, 0n)))
      .toMatchObject({ status: 'ok', reduceOnly: false, usdRemainingMinor: 0n });

    const { usdUsedMinor, tokens } = evaluateAccountCreditorPolicy(state, RIGHT, at(40n * ONE_USDC, 400n));
    expect(usdUsedMinor).toBe(40n * ONE_USD);
    expect(tokens.map(row => [row.tokenId, row.usdMinor, row.additionalCreditMinor])).toEqual([
      [1, 40n * ONE_USD, 60n * ONE_USDC],
      [SHARE, null, 600n],
    ]);

    const capped = makeEntityState(LEFT, none, { policy: { usdCreditLimitMinor: 100n * ONE_USD, tokenHardLimits: { [SHARE]: 500n } } });
    expect(creditorRiskTransitionError(capped, RIGHT, none, at(0n, 500n))).toBeUndefined();
    expect(creditorRiskTransitionError(capped, RIGHT, none, at(0n, 501n)))
      .toBe(`ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=${SHARE}:risk=501:limit=500`);
    // A debt that stays exactly at its cap blocks no other.
    expect(creditorRiskTransitionError(capped, RIGHT, at(0n, 500n), at(1n, 500n))).toBeUndefined();
  });

  test('a cap bounds the credit limit that a frame may sign', () => {
    const before = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 50n })]);
    const line = (rightCreditLimit: bigint) => withDeltas(before, [makeDelta(1, { rightCreditLimit })]);
    const state = makeEntityState(LEFT, before, { policy: { usdCreditLimitMinor: null, tokenHardLimits: { 1: 100n } } });
    expect(creditorRiskTransitionError(state, RIGHT, before, line(100n))).toBeUndefined();
    expect(creditorRiskTransitionError(state, RIGHT, before, line(101n)))
      .toBe('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:limitRequested=101:limit=100');
    // A line signed above a later cap may shrink towards it.
    expect(creditorRiskTransitionError(state, RIGHT, line(200n), line(150n))).toBeUndefined();
  });

  test('enforces exact micro-USD ceiling, dust +1 rejection, and left/right symmetry', () => {
    // $100 of a token with 6 decimals and of one with 18.
    for (const [tokenId, cap] of [[1, 100n * ONE_USDC], [2, ONE_WETH / 25n]] as const) for (const creditorId of [LEFT, RIGHT] as const) {
      const sign = creditorId === LEFT ? 1n : -1n;
      const owes = (amount: bigint) => [makeDelta(tokenId, { offdelta: sign * amount, rightCreditLimit: 2n * cap, leftCreditLimit: 2n * cap })];
      const before = makeAccount(creditorId, owes(0n));
      const state = makeEntityState(creditorId, before, {
        policy: { usdCreditLimitMinor: 100n * ONE_USD },
      });
      const counterpartyId = creditorId === LEFT ? RIGHT : LEFT;

      const atCap = withDeltas(before, owes(cap));
      expect(creditorRiskTransitionError(state, counterpartyId, before, atCap)).toBeUndefined();

      const overByDust = withDeltas(before, owes(cap + 1n));
      expect(creditorRiskTransitionError(state, counterpartyId, before, overByDust))
        .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');

      const hooks = workerChecks(state);
      expect(hooks.validateLocalCreditorRisk?.(before, atCap)).toBeUndefined();
      expect(hooks.validateLocalCreditorRisk?.(before, overByDust))
        .toBe(creditorRiskTransitionError(state, counterpartyId, before, overByDust));

      const evaluation = evaluateAccountCreditorPolicy(state, counterpartyId, overByDust);
      expect(evaluation.status).toBe('over_usd_limit');
      expect(evaluation.reduceOnly).toBe(true);
      expect(evaluation.usdUsedMinor).toBe(100n * ONE_USD + 1n);
      expect(evaluation.usdRemainingMinor).toBe(0n);
      expect(evaluation.maxRebalanceFeeBps).toBe(DEFAULT_MAX_REBALANCE_FEE_BPS);
      // The room that the wallet shows is exactly what the next frame may use.
      expect(evaluateAccountCreditorPolicy(state, counterpartyId, before).tokens[0]?.additionalCreditMinor).toBe(cap);
    }
  });

  test('never nets opposite-direction debt across tokens', () => {
    const before = makeAccount(LEFT, [
      makeDelta(1, { offdelta: -500n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
      makeDelta(3, { offdelta: 0n, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    const state = makeEntityState(LEFT, before, {
      policy: { usdCreditLimitMinor: 100n * ONE_USD },
    });
    const after = withDeltas(before, [
      makeDelta(1, { offdelta: -500n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
      makeDelta(3, { offdelta: 101n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, after))
      .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
  });

  test('reports the room that the USD cap leaves instead of raw credit limits', () => {
    const account = makeAccount(LEFT, [
      makeDelta(1, { offdelta: 40_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { offdelta: 0n, rightCreditLimit: 20n * ONE_WETH }),
      makeDelta(3, { offdelta: -500n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
    ]);
    const state = makeEntityState(LEFT, account, {
      policy: { usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR },
    });
    const evaluation = evaluateAccountCreditorPolicy(state, RIGHT, account);
    expect(evaluation.status).toBe('ok');
    expect(evaluation.usdUsedMinor).toBe(40_000n * ONE_USD);
    expect(evaluation.usdRemainingMinor).toBe(10_000n * ONE_USD);
    const weth = evaluation.tokens.find(entry => entry.tokenId === 2)!;
    expect(weth.additionalCreditMinor).toBe(4n * ONE_WETH);
    expect(weth.availableReceiveMinor).toBe(4n * ONE_WETH);
    const usdt = evaluation.tokens.find(entry => entry.tokenId === 3)!;
    expect(usdt.additionalCreditMinor).toBe(10_000n * ONE_USDC);
    expect(usdt.availableReceiveMinor).toBe(10_500n * ONE_USDC);
  });

  test('enforces strict < maxRebalanceFeeBps (<0.5% default, 0 disables, custom bps overrides)', () => {
    const makeRebalanceAccount = (baseFee: bigint, gasFee = 0n, liquidityFeeBps = 0n) => {
      const account = makeAccount(LEFT, [
        makeDelta(1, { offdelta: 500n * ONE_USDC, rightCreditLimit: 1_000n * ONE_USDC }),
      ]);
      account.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
        [1, {
          right: {
            policyVersion: 1,
            baseFee,
            gasFee,
            liquidityFeeBps,
            updatedAt: 1,
            noticePeriodSeconds: 1,
            effectiveAt: 1,
          },
        }],
      ]);
      account.shadow.rebalance.policy = PersistentAccountStateMap.fromEntries('rebalanceShadowPolicy', [
        [1, {
          r2cRequestSoftLimit: 500n * ONE_USDC,
          hardLimit: 10_000n * ONE_USDC,
          maxAcceptableFee: 100n * ONE_USDC,
        }],
      ]);
      return account;
    };

    expect(checkAutoRebalance(makeRebalanceAccount(2_499_999n), LEFT, RIGHT, 1_000)).toHaveLength(1);
    expect(checkAutoRebalance(makeRebalanceAccount(2_500_000n), LEFT, RIGHT, 1_000)).toHaveLength(0);
    expect(checkAutoRebalance(makeRebalanceAccount(1n), LEFT, RIGHT, 1_000, 0)).toHaveLength(0);
    expect(checkAutoRebalance(makeRebalanceAccount(2_500_000n), LEFT, RIGHT, 1_000, 100)).toHaveLength(1);
  });

  test('allows repayments, risk reduction, own funds, and already-reserved work even when over cap', () => {
    const before = makeAccount(LEFT, [
      makeDelta(2, { offdelta: 2n * ONE_WETH, rightCreditLimit: 10n * ONE_WETH, rightHold: ONE_WETH }),
    ]);
    const state = makeEntityState(LEFT, before, {
      policy: { usdCreditLimitMinor: 10n * ONE_USD, tokenHardLimits: { 2: ONE_WETH } },
    });
    const repay = withDeltas(before, [
      makeDelta(2, { offdelta: ONE_WETH, rightCreditLimit: 10n * ONE_WETH, rightHold: ONE_WETH }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, repay)).toBeUndefined();

    const growth = withDeltas(before, [
      makeDelta(2, { offdelta: 2n * ONE_WETH + 1n, rightCreditLimit: 10n * ONE_WETH, rightHold: ONE_WETH }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, growth))
      .toContain('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED');
  });

  test('counts holds in debtor risk via accountLendingRisk', () => {
    const before = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC })]);
    const state = makeEntityState(LEFT, before, {
      policy: { usdCreditLimitMinor: 100n * ONE_USD },
    });
    const held = withDeltas(before, [
      makeDelta(1, { rightCreditLimit: 200n * ONE_USDC, rightHold: 101n * ONE_USDC }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, held))
      .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
  });

  test('RIGHT repeats a lost credit refusal while its own proposal is pending', async () => {
    const env = createEmptyEnv('credit-policy-collision');
    installProofJurisdiction(env);
    const propose = async (from: string, to: string, amount: bigint) => {
      const account = makeAccount(from, [makeDelta(1, {
        leftCreditLimit: 200n * ONE_USDC,
        rightCreditLimit: 200n * ONE_USDC,
      })]);
      account.mempool = [{
        type: 'direct_payment',
        data: { tokenId: 1, amount, route: [to], fromEntityId: from, toEntityId: to, deliveryMode: 'direct' },
      }];
      const result = await proposeAccountFrame(createAccountConsensusContext(env), account, 2_000, 0);
      expect(result.outcome).toBe('proposed');
      return account;
    };
    const left = await propose(LEFT, RIGHT, 60n * ONE_USDC);
    const right = await propose(RIGHT, LEFT, ONE_USDC);
    const pending = right.pendingFrame?.stateHash;
    const sent = left.pendingAccountInput;
    if (sent?.kind !== 'ack_frame' || !sent.proposal.disputeHanko) throw new Error('EXPECTED_SIGNED_PROPOSAL');
    const inbound: AccountInput = {
      ...sent,
      proposal: {
        ...sent.proposal,
        frameHanko: HANKO,
        disputeHanko: { ...sent.proposal.disputeHanko, hanko: HANKO },
      },
    };
    const state = makeEntityState(RIGHT, forkAccountReplicaShell(right), {
      timestamp: 2_000,
      policy: { usdCreditLimitMinor: 50n * ONE_USD },
    });
    const ctx = {
      ...createAccountConsensusContext(env, state),
      verifyHanko: async () => ({ valid: true, entityId: LEFT }),
    };
    const receive = async () => {
      const result = await applyAccountInput(ctx, right, inbound, {
        entityTimestamp: 2_000, finalizedJHeight: 0, owningEntityIsHub: true, verifyHanko: ctx.verifyHanko,
      });
      if (!result.ok || result.response?.kind !== 'dispute') throw new Error('EXPECTED_CREDIT_REFUSAL');
      return result.response.disputeHanko;
    };
    const refusal = await receive();
    expect(refusal.proofNonce).toBe(sent.proposal.disputeHanko.proofNonce + 1);
    const next = right.proofHeader.nextProofNonce;
    expect(await receive()).toEqual(refusal);
    expect(right.proofHeader.nextProofNonce).toBe(next);
    expect(right.pendingFrame?.stateHash).toBe(pending);
    expect(right.currentHeight).toBe(1);
  });

  test('rejects inbound ACK without disputing when peer frame breaches local USD ceiling', async () => {
    const env = createEmptyEnv('credit-policy-inbound');
    installProofJurisdiction(env);
    const leftAccount = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC })], 1);
    const leftState = makeEntityState(LEFT, forkAccountReplicaShell(leftAccount), {
      policy: { usdCreditLimitMinor: 50n * ONE_USD },
    });
    const nextState: AccountReplica['state'] = {
      ...leftAccount.state,
      deltas: PersistentAccountStateMap.fromEntries('deltas', [
        [1, makeDelta(1, { offdelta: 60n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC })],
      ]),
    };
    const nextFrame: AccountFrame = {
      height: 2,
      timestamp: 1_010,
      jHeight: 0,
      accountTxs: [{
        type: 'direct_payment',
        data: {
          tokenId: 1,
          amount: 60n * ONE_USDC,
          route: [LEFT],
          fromEntityId: RIGHT,
          toEntityId: LEFT,
          deliveryMode: 'direct',
        },
      }],
      prevFrameHash: leftAccount.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(nextState),
      stateHash: '',
    };
    nextFrame.stateHash = computeFrameHash(nextFrame);
    const baseCtx = createAccountConsensusContext(env, leftState);
    const ctx = {
      ...baseCtx,
      verifyHanko: async () => ({ valid: true, entityId: RIGHT }),
    };
    const nextReplica: AccountReplica = { ...leftAccount, state: nextState };
    const proof = buildAccountProofBodyFromJurisdictions(ctx, nextReplica);
    const disputeHash = createDisputeProofHashWithNonce(
      nextState,
      proof.proofBodyHash,
      nextState.domain,
      1,
      false,
    );
    const inbound: Extract<AccountInput, { kind: 'ack_frame' }> = {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...leftAccount.state.domain },
      disputeConfig: { ...leftAccount.state.disputeConfig },
      watchSeed: leftAccount.state.watchSeed,
      proposal: {
        frame: nextFrame,
        frameHanko: HANKO,
        disputeHanko: {
          hash: disputeHash,
          hanko: HANKO,
          proofBodyHash: proof.proofBodyHash,
          proofNonce: 1,
          proposerIsLeft: false,
        },
      },
    };
    const security: AccountInputSecurityContext = {
      entityTimestamp: 1_010,
      finalizedJHeight: 0,
      owningEntityIsHub: true,
      verifyHanko: ctx.verifyHanko,
    };
    const result = await applyAccountInput(ctx, forkAccountReplicaShell(leftAccount), inbound, security);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('EXPECTED_CREDIT_REFUSAL_RESPONSE');
    expect(result.response?.kind).toBe('dispute');
    if (result.response?.kind === 'dispute') {
      expect(result.response.disputeHanko.proofNonce).toBe(2);
    }
    const genesisAccount = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC })], 0);
    const genesisState = makeEntityState(LEFT, forkAccountReplicaShell(genesisAccount), {
      policy: { usdCreditLimitMinor: 50n * ONE_USD },
    });
    const genesisCtx = {
      ...createAccountConsensusContext(env, genesisState),
      verifyHanko: async () => ({ valid: true, entityId: RIGHT }),
    };
    const genesisInbound: Extract<AccountInput, { kind: 'ack_frame' }> = {
      ...inbound,
      proposal: {
        ...inbound.proposal,
        frame: { ...nextFrame, height: 1, prevFrameHash: 'genesis' },
      },
    };
    genesisInbound.proposal.frame.stateHash = computeFrameHash(genesisInbound.proposal.frame);
    const genesisRes = await applyAccountInput(genesisCtx, forkAccountReplicaShell(genesisAccount), genesisInbound, security);
    expect(genesisRes.ok).toBe(false);
    expect(accountInputPeerRejectionCode(genesisRes)).toBe('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED');
    // Counterexample (Neon #2.2): on the non-refusable branch (height=1 / missing proof),
    // missing or invalid disputeHanko must still fail dispute validation rather than soft-rejecting.
    const missingProofGenesis: Extract<AccountInput, { kind: 'ack_frame' }> = {
      ...genesisInbound,
      proposal: {
        frame: genesisInbound.proposal.frame,
        frameHanko: HANKO,
      },
    };
    const missingGenesisRes = await applyAccountInput(
      genesisCtx,
      forkAccountReplicaShell(genesisAccount),
      missingProofGenesis,
      security,
    );
    expect(missingGenesisRes.ok).toBe(false);
    expect(accountInputPeerRejectionCode(missingGenesisRes)).toBe('ACCOUNT_INPUT_FRAME_GENESIS_INVALID');
    if (!missingGenesisRes.ok && missingGenesisRes.disposition === 'rejected') {
      expect(missingGenesisRes.rejection.message).toContain('DISPUTE_HANKO_REQUIRED');
    }
    const missingProofH2: Extract<AccountInput, { kind: 'ack_frame' }> = {
      ...inbound,
      proposal: {
        frame: inbound.proposal.frame,
        frameHanko: HANKO,
      },
    };
    const missingH2Res = await applyAccountInput(
      ctx,
      forkAccountReplicaShell(leftAccount),
      missingProofH2,
      security,
    );
    expect(missingH2Res.ok).toBe(false);
    if (!missingH2Res.ok) {
      expect(missingH2Res.disposition).toBe('dispute');
      if (missingH2Res.disposition === 'dispute') {
        expect(missingH2Res.disputeRequired.reason).toContain('DISPUTE_HANKO_REQUIRED');
      }
    }
  });

  test('refuses raising peerCreditLimit above tokenHardLimits on extendCredit and credit_request followup', () => {
    const account = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 50n * ONE_USDC })]);
    const state = makeEntityState(LEFT, account, {
      policy: { usdCreditLimitMinor: null, tokenHardLimits: { 1: 100n * ONE_USDC } },
      isHub: true,
    });
    expect(() => handleExtendCreditEntityTx(createEntityFrameCandidateState(state), {
      type: 'extendCredit',
      data: { counterpartyEntityId: RIGHT, tokenId: 1, amount: 150n * ONE_USDC },
    })).toThrow('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED');

    const lowered = handleExtendCreditEntityTx(createEntityFrameCandidateState(state), {
      type: 'extendCredit',
      data: { counterpartyEntityId: RIGHT, tokenId: 1, amount: 25n * ONE_USDC },
    });
    expect(lowered.accountTxs?.length).toBe(1);

    const targets: Array<{ accountId: string; tx: AccountTx }> = [];
    applyCommittedCreditRequestFollowup(
      state,
      RIGHT,
      { type: 'credit_request', data: { requestId: 'credit-0123456789abcdef', requesterEntityId: RIGHT, tokenId: 1, amount: 200n * ONE_USDC } },
      false,
      targets,
    );
    expect(targets.length).toBe(0);
  });

  test('stores the policy, commits it into the Entity state root and refuses a field it does not know', () => {
    const account = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 100n * ONE_USDC })]);
    const baseState = makeEntityState(LEFT, account, { timestamp: 2_000 });
    const command = {
      type: 'setAccountCreditPolicy' as const,
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 250n * ONE_USD,
        tokenHardLimits: { 1: 100n * ONE_USDC, 2: 0n },
        maxRebalanceFeeBps: 25,
      },
    };
    const updated = handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState(baseState), command).newState;
    expect(computeCanonicalEntityConsensusStateHashCold(updated))
      .not.toBe(computeCanonicalEntityConsensusStateHashCold(baseState));

    const doc = projectEntityCoreDoc(updated);
    const hydrated = hydrateEntityStateFromStorage({
      core: validateStorageEntityCoreDocValue(doc),
      accounts: new Map([[RIGHT, account]]),
      books: new Map(),
    });
    expect(computeCanonicalEntityConsensusStateHashCold(hydrated))
      .toBe(computeCanonicalEntityConsensusStateHashCold(updated));
    const record = hydrated.accountCreditPolicies?.[RIGHT];
    expect(record).toEqual({
      usdCreditLimitMinor: (250n * ONE_USD).toString(),
      tokenHardLimits: { '1': (100n * ONE_USDC).toString(), '2': '0' },
      maxRebalanceFeeBps: 25,
      updatedAt: 2_000,
    });

    const evaluation = evaluateAccountCreditorPolicy(hydrated, RIGHT);
    expect(evaluation.status).toBe('ok');
    expect(evaluation.usdCreditLimitMinor).toBe(250n * ONE_USD);
    expect(evaluation.maxRebalanceFeeBps).toBe(25);

    for (const unknown of [{ maxQuoteAgeMs: 5_000 }, { observedQuotes: {} }]) {
      const field = `extra=${Object.keys(unknown)[0]}`;
      expect(() => validateStorageEntityCoreDocValue({ ...doc, accountCreditPolicies: { [RIGHT]: { ...record, ...unknown } } })).toThrow(field);
      expect(() => validateEntityTx({ ...command, data: { ...command.data, ...unknown } }, 'TEST_COMMAND')).toThrow(field);
    }
  });

  test('a cap for an id that no token can have is refused in the command and in a stored record', () => {
    const state = makeEntityState(LEFT, makeAccount(LEFT, [makeDelta(1)]), { timestamp: 2_000 });
    const doc = projectEntityCoreDoc(state);
    for (const [tokenId, refused] of [[0, true], ['01', true], [1, false], [65_535, false], [65_536, true]] as const) {
      const command = () => handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState(state), {
        type: 'setAccountCreditPolicy',
        data: { counterpartyEntityId: RIGHT, usdCreditLimitMinor: null, tokenHardLimits: { [tokenId]: 1n } },
      });
      const record = { usdCreditLimitMinor: null, tokenHardLimits: { [tokenId]: '1' }, updatedAt: 2_000 };
      const stored = () => validateStorageEntityCoreDocValue({ ...doc, accountCreditPolicies: { [RIGHT]: record } });
      if (refused) {
        expect(command).toThrow(`ACCOUNT_CREDIT_POLICY_TOKEN_ID_INVALID:${tokenId}`);
        expect(stored).toThrow(`TOKEN_CAP:${tokenId}`);
      } else {
        expect(evaluateAccountCreditorPolicy(command().newState, RIGHT).status).toBe('ok');
        expect(stored).not.toThrow();
      }
    }
  });

  test('executes multi-asset onboarding and inbound USD policy enforcement inside the single-owner TS Account Worker', async () => {
    const clientWallet = HDNodeWallet.createRandom();
    const hubWallet = HDNodeWallet.createRandom();
    const clientSigner = clientWallet.address.toLowerCase();
    const hubSigner = hubWallet.address.toLowerCase();
    const clientId = generateLazyEntityId([clientSigner], [1n], 1n).toLowerCase();
    const hubId = generateLazyEntityId([hubSigner], [1n], 1n).toLowerCase();
    const isClientLeft = clientId < hubId;
    const leftId = isClientLeft ? clientId : hubId;
    const rightId = isClientLeft ? hubId : clientId;
    const clientSign = isClientLeft ? 1n : -1n;

    const jurisdiction = {
      name: 'j1',
      address: 'jreplica://j1',
      chainId: 31_337,
      depositoryAddress: DEPOSITORY,
      entityRegistryAddress: REGISTRY,
      usdReferenceTokens: USD_ANCHORS,
    };
    const makeClientEnv = (label: string) => {
      const env = createEmptyEnv(label);
      env.scenarioMode = true;
      env.runtimeSeed = 'worker-credit-policy-seed';
      registerSignerKey(env, clientSigner, Buffer.from(clientWallet.privateKey.slice(2), 'hex'));
      registerSignerKey(env, hubSigner, Buffer.from(hubWallet.privateKey.slice(2), 'hex'));
      const jReplica = createJReplica(env, jurisdiction.name, jurisdiction.depositoryAddress);
      jReplica.chainId = jurisdiction.chainId;
      jReplica.contracts = {
        ...jReplica.contracts,
        account: `0x${'dd'.repeat(20)}`,
        depository: DEPOSITORY,
        entityRegistry: REGISTRY,
        clauseEvaluator: `0x${'ee'.repeat(20)}`,
      };
      env.state.jReplicas.set(jurisdiction.name, jReplica);
      return env;
    };

    const env = makeClientEnv('credit-policy-worker-onboard');
    const clientEnc = provisionEntityEncryptionKey(env, clientId, HDNodeWallet.createRandom().privateKey);
    const clientState: EntityState = {
      entityId: clientId,
      height: 0,
      timestamp: 2_000,
      nonces: new Map(),
      proposals: new Map(),
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [clientSigner],
        shares: { [clientSigner]: 1n },
        jurisdiction,
      },
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(clientId, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      entityEncryptionPublicKey: clientEnc,
      profile: { name: 'Client', isHub: false, avatar: '', bio: '', website: '' },
      paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
    };
    const clientReplica: EntityReplica = {
      entityId: clientId,
      signerId: clientSigner,
      entityEncPubKey: clientEnc,
      state: clientState,
      mempool: [],
    };
    const authority = new TsAccountWorkerAuthority(env, 2);
    env.accountAuthorityEntityStageProvider = authority.provider;
    env.accountAuthorityExecutionMode = 'cutover';
    try {
      const onboard = await runAccountAuthorityEntityStage(
        env,
        {
          ownerEntityId: clientId,
          ownerSignerId: clientSigner,
          provider: authority.provider,
          occurrence: { kind: 'runtime-input', inputIndex: 0 },
        },
        () => applyEntityInput(env, clientReplica, {
          entityId: clientId,
          signerId: clientSigner,
          entityTxs: [
            {
              type: 'openAccount',
              data: {
                targetEntityId: hubId,
                tokenId: 1,
                creditAmount: 50_000n * ONE_USDC,
                disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
                accountDomain: { chainId: 31_337, depositoryAddress: DEPOSITORY },
                watchSeed: WATCH_SEED,
              },
            },
            { type: 'extendCredit', data: { counterpartyEntityId: hubId, tokenId: 3, amount: 50_000n * ONE_USDC } },
            { type: 'extendCredit', data: { counterpartyEntityId: hubId, tokenId: 2, amount: 20n * ONE_WETH } },
            {
              type: 'setAccountCreditPolicy',
              data: {
                counterpartyEntityId: hubId,
                usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
                maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
              },
            },
          ],
        }),
      );
      const afterOnboard = onboard.workingReplica.state;
      const openedAccount = afterOnboard.accounts.get(hubId);
      expect(openedAccount).toBeDefined();
      expect(openedAccount?.mempool).toHaveLength(0);
      expect(openedAccount?.pendingFrame?.accountTxs).toHaveLength(6);
      expect(afterOnboard.accountCreditPolicies?.[hubId]?.usdCreditLimitMinor)
        .toBe(DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR.toString());
      expect(afterOnboard.accountCreditPolicies?.[hubId]?.maxRebalanceFeeBps)
        .toBe(DEFAULT_MAX_REBALANCE_FEE_BPS);
      expect(await authority.provider.hasMatchingAccountsRoot?.(
        clientId, clientSigner, afterOnboard.accounts.rootHash(),
      )).toBe(true);
    } finally {
      await authority.close();
    }

    const inboundEnv = makeClientEnv('credit-policy-worker-inbound');
    const hubState: EntityState = {
      entityId: hubId,
      height: 1,
      timestamp: 2_010,
      nonces: new Map(),
      proposals: new Map(),
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [hubSigner],
        shares: { [hubSigner]: 1n },
        jurisdiction,
      },
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(hubId, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      entityEncryptionPublicKey: ENC_KEY,
      profile: { name: 'Hub', isHub: true, avatar: '', bio: '', website: '' },
      paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
    };
    const baseDeltas = [
      makeDelta(1, { leftCreditLimit: 50_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { leftCreditLimit: 30n * ONE_WETH, rightCreditLimit: 30n * ONE_WETH }),
      makeDelta(3, { leftCreditLimit: 50_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
    ];
    const settledAccount = makeAccount(clientId, baseDeltas, 1);
    settledAccount.state = { ...settledAccount.state, leftEntity: leftId, rightEntity: rightId };
    settledAccount.proofHeader = { ...settledAccount.proofHeader, fromEntity: clientId, toEntity: hubId };
    settledAccount.currentFrame = {
      ...settledAccount.currentFrame,
      timestamp: 2_000,
      accountStateRoot: computeAccountStateRoot(settledAccount.state),
    };
    settledAccount.currentFrame.stateHash = computeFrameHash(settledAccount.currentFrame);
    const clientInboundState = makeEntityState(clientId, settledAccount, {
      timestamp: 2_010,
      isHub: false,
      validator: clientSigner,
      policy: {
        usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
        maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
      },
    });
    const buildSignedAck = async (wethAmount: bigint): Promise<Extract<AccountInput, { kind: 'ack_frame' }>> => {
      const nextState: AccountReplica['state'] = {
        ...settledAccount.state,
        deltas: PersistentAccountStateMap.fromEntries('deltas', [
          makeDelta(1, { leftCreditLimit: 50_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
          makeDelta(2, { offdelta: clientSign * wethAmount, leftCreditLimit: 30n * ONE_WETH, rightCreditLimit: 30n * ONE_WETH }),
          makeDelta(3, { leftCreditLimit: 50_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
        ].map(delta => [delta.tokenId, delta])),
      };
      const nextFrame: AccountFrame = {
        height: 2,
        timestamp: 2_010,
        jHeight: 0,
        accountTxs: [{
          type: 'direct_payment',
          data: {
            tokenId: 2,
            amount: wethAmount,
            route: [clientId],
            fromEntityId: hubId,
            toEntityId: clientId,
            deliveryMode: 'direct',
          },
        }],
        prevFrameHash: settledAccount.currentFrame.stateHash,
        accountStateRoot: computeAccountStateRoot(nextState),
        stateHash: '',
      };
      nextFrame.stateHash = computeFrameHash(nextFrame);
      const proof = buildAccountProofBodyFromJurisdictions(inboundEnv.state, { ...settledAccount, state: nextState });
      const disputeHash = createDisputeProofHashWithNonce(
        nextState, proof.proofBodyHash, nextState.domain, 1, !isClientLeft,
      );
      const [frameHanko, disputeSig] = await signEntityHashes(
        inboundEnv, hubId, hubSigner, [nextFrame.stateHash, disputeHash], hubState,
      );
      return {
        kind: 'ack_frame',
        fromEntityId: hubId,
        toEntityId: clientId,
        domain: { ...settledAccount.state.domain },
        disputeConfig: { ...settledAccount.state.disputeConfig },
        watchSeed: settledAccount.state.watchSeed,
        proposal: {
          frame: nextFrame,
          frameHanko: frameHanko!,
          disputeHanko: {
            hash: disputeHash,
            hanko: disputeSig!,
            proofBodyHash: proof.proofBodyHash,
            proofNonce: 1,
            proposerIsLeft: !isClientLeft,
          },
        },
      };
    };

    const inboundAuthority = new TsAccountWorkerAuthority(inboundEnv, 2);
    try {
      const common = {
        ownerEntityId: clientId,
        ownerSignerId: clientSigner,
        unsupportedEntityTxTypes: [] as const,
      };
      const overCapInput = await buildSignedAck(21n * ONE_WETH);
      const overCapMat = await inboundAuthority.provider.executeAccountInboundBatch({
        ...common,
        occurrence: { kind: 'runtime-input', inputIndex: 1 },
        expectedAccountsRoot: clientInboundState.accounts.rootHash(),
        entityState: clientInboundState,
        entityContext: undefined,
        requests: [{
          accountId: hubId,
          account: forkAccountReplicaShell(settledAccount),
          input: overCapInput,
          entityTimestamp: 2_010,
          finalizedJHeight: 0,
        }],
      });
      const overCapRes = overCapMat[0]!({
        account: settledAccount,
        input: overCapInput,
        entityTimestamp: 2_010,
        finalizedJHeight: 0,
      });
      expect(overCapRes.ok).toBe(true);
      if (overCapRes.ok) expect(overCapRes.response?.kind).toBe('dispute');
      await inboundAuthority.provider.discardEntityFrameAttempt({
        ownerEntityId: clientId,
        ownerSignerId: clientSigner,
        occurrence: { kind: 'runtime-input', inputIndex: 1 },
      });

      const smallInput = await buildSignedAck(ONE_WETH / 1_000n);
      const smallMat = await inboundAuthority.provider.executeAccountInboundBatch({
        ...common,
        occurrence: { kind: 'runtime-input', inputIndex: 2 },
        expectedAccountsRoot: clientInboundState.accounts.rootHash(),
        entityState: clientInboundState,
        entityContext: undefined,
        requests: [{
          accountId: hubId,
          account: forkAccountReplicaShell(settledAccount),
          input: smallInput,
          entityTimestamp: 2_010,
          finalizedJHeight: 0,
        }],
      });
      const smallRes = smallMat[0]!({
        account: settledAccount,
        input: smallInput,
        entityTimestamp: 2_010,
        finalizedJHeight: 0,
      });
      expect(smallRes.ok).toBe(true);
      if (smallRes.ok) expect(smallRes.response?.kind).toBe('ack');
    } finally {
      await inboundAuthority.close();
    }
  });

  // LEFT proposes payments to RIGHT. RIGHT is the creditor whose policy we evaluate.
  const proposePayments = async (deltas: readonly Delta[], usdCreditLimitMinor: bigint, tokenId: number, amounts: bigint[]) => {
    const account = makeAccount(LEFT, deltas);
    const creditor = makeEntityState(RIGHT, makeAccount(RIGHT, deltas), { timestamp: 2_000, policy: { usdCreditLimitMinor } });
    const payments: AccountTx[] = amounts.map(amount => ({
      type: 'direct_payment',
      data: { tokenId, amount, route: [RIGHT], fromEntityId: LEFT, toEntityId: RIGHT, deliveryMode: 'direct' },
    }));
    account.mempool = [...payments];
    const env = createEmptyEnv('credit-policy-nonblocking-proposal');
    installProofJurisdiction(env);
    const proposal = await proposeAccountFrame(createAccountConsensusContext(env, creditor), account, 2_000, 0);
    expect(proposal.outcome).toBe('proposed');
    return { account, payments, dropped: proposal.proposalDroppedTransactions };
  };

  test('defers only the payment above the observer’s USD cap and proposes the affordable one', async () => {
    const deltas = [makeDelta(1, { leftCreditLimit: 500n * ONE_USDC, rightCreditLimit: 500n * ONE_USDC })];
    const { account, payments: [overCap, affordable], dropped } =
      await proposePayments(deltas, 100n * ONE_USD, 1, [150n * ONE_USDC, 50n * ONE_USDC]);
    expect(dropped).toMatchObject([{
      index: 0, disposition: 'deferred', code: 'ACCOUNT_CREDIT_POLICY_DEFERRED',
      message: expect.stringContaining('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED'),
    }]);
    expect(account.pendingFrame?.accountTxs).toEqual([affordable]);
    expect(account.mempool).toEqual([overCap]);
  });

  test('a token without a rate never passes the units signed for it, beside a USD debt at its limit', async () => {
    const deltas = [
      makeDelta(1, { offdelta: -100n * ONE_USDC, leftCreditLimit: 100n * ONE_USDC }),
      makeDelta(9, { leftCreditLimit: 1_000n }),
    ];
    const { account, payments: [, exact], dropped } = await proposePayments(deltas, 100n * ONE_USD, 9, [1_001n, 1_000n]);
    expect(dropped).toMatchObject([{ index: 0, message: expect.stringContaining('Insufficient capacity') }]);
    expect(account.pendingFrame?.accountTxs).toEqual([exact]);
  });

  test('a debt above its token cap makes every other token reduce-only', () => {
    const owes = (usdc: bigint, weth: bigint) => [
      makeDelta(1, { offdelta: usdc, rightCreditLimit: 10_000n * ONE_USDC }),
      makeDelta(2, { offdelta: weth, rightCreditLimit: 10n * ONE_WETH }),
    ];
    const before = makeAccount(LEFT, owes(100n * ONE_USDC, 2n * ONE_WETH));
    for (const usdCreditLimitMinor of [50_000n * ONE_USD, null]) {
      const state = makeEntityState(LEFT, before, { policy: { usdCreditLimitMinor, tokenHardLimits: { 2: ONE_WETH } } });
      expect(creditorRiskTransitionError(state, RIGHT, before, withDeltas(before, owes(200n * ONE_USDC, 2n * ONE_WETH))))
        .toContain('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=2');
      const above = evaluateAccountCreditorPolicy(state, RIGHT);
      expect(above.reduceOnly).toBe(true);
      expect(above.tokens.every(token => token.additionalCreditMinor === 0n)).toBe(true);
      const below = evaluateAccountCreditorPolicy(state, RIGHT, withDeltas(before, owes(100n * ONE_USDC, ONE_WETH / 2n)));
      expect(below.status).toBe('ok');
      expect(below.reduceOnly).toBe(false);
    }
  });

  test('every hub has its own policy, whatever the order they were set in', () => {
    const hubA = `0x${'aa'.repeat(32)}`;
    const hubB = `0x${'bb'.repeat(32)}`;
    const makeHubAccount = (hub: string): AccountReplica => {
      const base = makeAccount(LEFT, [
        makeDelta(1, { offdelta: 48_500n * ONE_USDC, rightCreditLimit: 60_000n * ONE_USDC }),
        makeDelta(2, { offdelta: 0n, rightCreditLimit: 10n * ONE_WETH }),
      ]);
      const state: AccountReplica['state'] = { ...base.state, leftEntity: LEFT, rightEntity: hub };
      const currentFrame = { ...base.currentFrame, accountStateRoot: computeAccountStateRoot(state) };
      currentFrame.stateHash = computeFrameHash({ ...currentFrame, stateHash: '' });
      return {
        ...base,
        state,
        currentFrame,
        proofHeader: { ...base.proofHeader, fromEntity: LEFT, toEntity: hub },
      };
    };
    const accountA = makeHubAccount(hubA);
    const accountB = makeHubAccount(hubB);
    const baseState: EntityState = {
      ...makeEntityState(LEFT, accountA, { timestamp: 5_000 }),
      accounts: PersistentEntityAccountMap.fromEntries(
        [[hubA, accountA], [hubB, accountB]],
        LEFT,
        computeEntityAccountValueHash,
      ),
    };
    const configure = (state: EntityState, hub: string, usdLimit: bigint) =>
      handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState(state), {
        type: 'setAccountCreditPolicy',
        data: { counterpartyEntityId: hub, usdCreditLimitMinor: usdLimit * ONE_USD },
      }).newState;

    const ab = configure(configure(baseState, hubA, 50_000n), hubB, 51_000n);
    const ba = configure(configure(baseState, hubB, 51_000n), hubA, 50_000n);
    expect(computeCanonicalEntityConsensusStateHashCold(ab))
      .toBe(computeCanonicalEntityConsensusStateHashCold(ba));

    const grow = (base: AccountReplica) => withDeltas(base, [
      makeDelta(1, { offdelta: 48_500n * ONE_USDC, rightCreditLimit: 60_000n * ONE_USDC }),
      makeDelta(2, { offdelta: ONE_WETH, rightCreditLimit: 10n * ONE_WETH }),
    ]);
    for (const state of [ab, ba]) {
      expect(creditorRiskTransitionError(state, hubA, accountA, grow(accountA)))
        .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
      expect(creditorRiskTransitionError(state, hubB, accountB, grow(accountB)))
        .toBeUndefined();
      const hooks = workerChecks(state);
      expect(hooks.validateLocalCreditorRisk?.(accountA, grow(accountA)))
        .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
      expect(hooks.validateLocalCreditorRisk?.(accountB, grow(accountB)))
        .toBeUndefined();
    }
  });

  test('RC5: portfolio-wide reduceOnly blocks single-frame A=101->100 + B=0->1000 bypass', () => {
    const before = makeAccount(LEFT, [
      makeDelta(1, { offdelta: 101n, rightCreditLimit: 1_000n }),
      makeDelta(2, { offdelta: 0n, rightCreditLimit: 2_000n }),
    ]);
    const after = withDeltas(before, [
      makeDelta(1, { offdelta: 100n, rightCreditLimit: 1_000n }),
      makeDelta(2, { offdelta: 1_000n, rightCreditLimit: 2_000n }),
    ]);
    const state = makeEntityState(LEFT, before, {
      timestamp: 5_000,
      policy: {
        usdCreditLimitMinor: null,
        tokenHardLimits: { 1: 100n, 2: 1_000n },
      },
    });
    expect(creditorRiskTransitionError(state, RIGHT, before, after))
      .toContain('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=101:limit=100');
  });

  test('above the USD cap repaying one debt buys no room for another', () => {
    const owes = (usdc: bigint, weth: bigint) => [
      makeDelta(1, { offdelta: usdc, rightCreditLimit: 200n * ONE_USDC }),
      makeDelta(2, { offdelta: weth, rightCreditLimit: 10n * ONE_WETH }),
    ];
    const before = makeAccount(LEFT, owes(0n, ONE_WETH));
    const state = makeEntityState(LEFT, before, { policy: { usdCreditLimitMinor: 100n * ONE_USD } });
    expect(creditorRiskTransitionError(state, RIGHT, before, withDeltas(before, owes(50n * ONE_USDC, 0n))))
      .toBe('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED:used=2500000000:limit=100000000');
    expect(creditorRiskTransitionError(state, RIGHT, before, withDeltas(before, owes(0n, 0n)))).toBeUndefined();
  });

  test('RC6: proposer checks cumulative reduceOnly against base account so curing tx is not wedged', async () => {
    const base = makeAccount(LEFT, [
      makeDelta(1, { offdelta: 101n, rightCreditLimit: 500n, leftCreditLimit: 500n }),
      makeDelta(3, { offdelta: 0n, rightCreditLimit: 500n, leftCreditLimit: 500n }),
    ]);
    base.mempool = [
      {
        type: 'direct_payment',
        data: { tokenId: 1, amount: 6n, route: [RIGHT], fromEntityId: LEFT, toEntityId: RIGHT, deliveryMode: 'direct' },
      },
      {
        type: 'direct_payment',
        data: { tokenId: 3, amount: 10n, route: [RIGHT], fromEntityId: LEFT, toEntityId: RIGHT, deliveryMode: 'direct' },
      },
    ];
    const state = makeEntityState(LEFT, base, {
      policy: { usdCreditLimitMinor: null, tokenHardLimits: { 1: 100n, 3: 1_000n } },
    });
    const env = createEmptyEnv('rc6-proposer-reduceonly');
    installProofJurisdiction(env);
    const baseCtx = createAccountConsensusContext(env, state);
    // Non-compositional reduceOnly policy matching creditorRiskTransitionError:
    // tx1 cures token 1 (101->95), tx2 touches token 3 (blocked iff before still has token 1 > 100).
    const ctx = {
      ...baseCtx,
      validateLocalCreditorRisk: (before: AccountReplica, after: AccountReplica) => {
        const beforeT1 = before.state.deltas.get(1)?.offdelta ?? 0n;
        const afterT3 = after.state.deltas.get(3)?.offdelta ?? 0n;
        const beforeT3 = before.state.deltas.get(3)?.offdelta ?? 0n;
        if (afterT3 !== beforeT3 && beforeT1 > 100n) {
          return 'ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=101:limit=100';
        }
        return undefined;
      },
    };
    const account = forkAccountReplicaShell(base);
    const res = await proposeAccountFrame(ctx, account, 2_000, 0);
    expect(res.outcome).toBe('proposed');
    expect(account.pendingFrame?.accountTxs).toHaveLength(1);
    const proposed = account.pendingFrame?.accountTxs[0];
    expect(proposed?.type).toBe('direct_payment');
    if (proposed?.type === 'direct_payment') {
      expect(proposed.data.tokenId).toBe(1);
    }
    expect(res.proposalDroppedTransactions?.some(d => d.code === 'ACCOUNT_CREDIT_POLICY_DEFERRED')).toBe(true);
  });

  test('defers accountInput(P) behind setAccountCreditPolicy(P) and rejects mixed frame shape', () => {
    const base = makeAccount(LEFT, [makeDelta(1)]);
    const state = makeEntityState(LEFT, base);
    const setPolicyTx = {
      type: 'setAccountCreditPolicy' as const,
      data: { counterpartyEntityId: RIGHT, usdCreditLimitMinor: 100n },
    };
    const inboundTx = {
      type: 'accountInput' as const,
      data: {
        fromEntityId: RIGHT,
        toEntityId: LEFT,
        chainId: 31337,
        depositoryAddress: `0x${'11'.repeat(20)}`,
        kind: 'ack' as const,
        height: 1,
        prevHanko: `0x${'22'.repeat(65)}` as HankoString,
      },
    } as unknown as import('../../../types/entity-tx').EntityTx;
    expect(findCounterpartyCreditPolicyConflict(state, [setPolicyTx, inboundTx])).toBe(RIGHT);
    expect(findCounterpartyCreditPolicyConflict(state, [inboundTx, setPolicyTx])).toBeNull();
    const filtered = withoutCounterpartyCreditPolicyConflicts(state, [setPolicyTx, inboundTx]);
    expect(filtered.map(tx => tx.type)).toEqual(['setAccountCreditPolicy']);
    const allowed = withoutCounterpartyCreditPolicyConflicts(state, [inboundTx, setPolicyTx]);
    expect(allowed.map(tx => tx.type)).toEqual(['accountInput', 'setAccountCreditPolicy']);
  });

  test('RC7: withoutCounterpartyCreditPolicyConflicts drops intra-command policy->accountInput even on first tx', () => {
    const base = makeAccount(LEFT, [makeDelta(1)]);
    const state = makeEntityState(LEFT, base);
    const wrapped = {
      type: 'runtimeOutput' as const,
      data: {
        entityTxs: [
          { type: 'setAccountCreditPolicy' as const, data: { counterpartyEntityId: RIGHT, usdCreditLimitMinor: 100n } },
          {
            type: 'accountInput' as const,
            data: {
              fromEntityId: RIGHT,
              toEntityId: LEFT,
              chainId: 31337,
              depositoryAddress: `0x${'11'.repeat(20)}`,
              kind: 'ack' as const,
              height: 1,
              prevHanko: `0x${'22'.repeat(65)}` as HankoString,
            },
          },
        ],
      },
    } as unknown as import('../../../types/entity-tx').EntityTx;
    expect(withoutCounterpartyCreditPolicyConflicts(state, [wrapped])).toEqual([]);
  });

  test('RC7: setAccountCreditPolicy rejects stale expectedPolicyFingerprint', () => {
    const base = makeAccount(LEFT, [makeDelta(1)]);
    const state0 = makeEntityState(LEFT, base);
    const eval0 = evaluateAccountCreditorPolicy(state0, RIGHT);
    expect(eval0.policyFingerprint).toBe('unconfigured');

    const state1 = handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState(state0), {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 50_000_000_000n,
        expectedPolicyFingerprint: eval0.policyFingerprint,
      },
    }).newState;
    const eval1 = evaluateAccountCreditorPolicy(state1, RIGHT);
    expect(eval1.policyFingerprint).not.toBe('unconfigured');

    const state2 = handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState({ ...state1, timestamp: state1.timestamp + 1_000 }), {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 0n,
          expectedPolicyFingerprint: eval1.policyFingerprint,
        },
      }).newState;
    expect(() =>
      handleSetAccountCreditPolicyEntityTx(createEntityFrameCandidateState(state2), {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 50_000_000_000n,
          expectedPolicyFingerprint: eval1.policyFingerprint,
        },
      }),
    ).toThrow('ACCOUNT_CREDIT_POLICY_STALE_REVISION');
  });

  test('RC10: refuses an incoming cross_pull_lock above the USD cap with the unchanged state signed again', async () => {
    const env = createEmptyEnv('rc10-cross-pull-lock');
    installProofJurisdiction(env);
    const leftAccount = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC })], 1);
    const leftState = makeEntityState(LEFT, forkAccountReplicaShell(leftAccount), {
      policy: { usdCreditLimitMinor: 50n * ONE_USD },
    });
    const sourceJ = { name: 'j1', chainId: 31_337, depositoryAddress: DEPOSITORY, entityRegistryAddress: REGISTRY };
    const targetJ = { name: 'j2', chainId: 31_338, depositoryAddress: DEPOSITORY, entityRegistryAddress: REGISTRY };
    const signerA = `0x${'31'.repeat(20)}`;
    const signerB = `0x${'32'.repeat(20)}`;
    const signerC = `0x${'33'.repeat(20)}`;
    const signerD = `0x${'34'.repeat(20)}`;
    const intent: CrossJurisdictionSwapRoute = {
      orderId: 'rc10-pull-order',
      sourceSignerId: signerA,
      sourceHubSignerId: signerB,
      targetHubSignerId: signerC,
      targetSignerId: signerD,
      source: { jurisdiction: getJurisdictionStackId(sourceJ), entityId: RIGHT, counterpartyEntityId: LEFT, tokenId: 1, amount: 60n * ONE_USDC },
      target: { jurisdiction: getJurisdictionStackId(targetJ), entityId: THIRD, counterpartyEntityId: LEFT, tokenId: 1, amount: 60n * ONE_USDC },
      status: 'intent',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const route = withCanonicalCrossJurisdictionRouteHash({
      ...buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: 'rc10-seed', now: 1_000 }),
      status: 'resting',
    });
    const pullLockTx: AccountTx = {
      type: 'cross_pull_lock',
      data: { leg: 'source', route },
    };
    const baseCtx = createAccountConsensusContext(env, leftState);
    const ctx = { ...baseCtx, verifyHanko: async () => ({ valid: true, entityId: RIGHT }) };
    const draftOverlay = beginAccountTransition(forkAccountReplicaShell(leftAccount));
    const draftView = accountTransitionView(draftOverlay);
    const applyRes = await applyAccountTx(draftView, pullLockTx, false, 1_010, 0, { consensusContext: ctx });
    expect(applyRes.ok).toBe(true);
    const nextReplica = commitAccountTransition(draftOverlay, 'rc10-cross-pull').account;
    const nextFrame: AccountFrame = {
      height: 2,
      timestamp: 1_010,
      jHeight: 0,
      accountTxs: [pullLockTx],
      prevFrameHash: leftAccount.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(nextReplica.state),
      stateHash: '',
    };
    nextFrame.stateHash = computeFrameHash(nextFrame);
    const proof = buildAccountProofBodyFromJurisdictions(ctx, nextReplica);
    const disputeHash = createDisputeProofHashWithNonce(
      nextReplica.state,
      proof.proofBodyHash,
      nextReplica.state.domain,
      1,
      false,
    );
    const inbound: Extract<AccountInput, { kind: 'ack_frame' }> = {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...leftAccount.state.domain },
      disputeConfig: { ...leftAccount.state.disputeConfig },
      watchSeed: leftAccount.state.watchSeed,
      proposal: {
        frame: nextFrame,
        frameHanko: HANKO,
        disputeHanko: {
          hash: disputeHash,
          hanko: HANKO,
          proofBodyHash: proof.proofBodyHash,
          proofNonce: 1,
          proposerIsLeft: false,
        },
      },
    };
    const security: AccountInputSecurityContext = {
      entityTimestamp: 1_010,
      finalizedJHeight: 0,
      owningEntityIsHub: true,
      verifyHanko: ctx.verifyHanko,
    };
    // Without a signed answer the lock would stay pending at its sender for ever.
    expect(await applyAccountInput(ctx, forkAccountReplicaShell(leftAccount), inbound, security)).toMatchObject({
      ok: true,
      endedOpenings: [{ orderId: route.orderId, reason: 'above-limit' }],
      response: { kind: 'dispute', disputeHanko: { proofNonce: 2 } },
    });
  });

  test('RC10: catches per-tx intermediate risk increase in [swap_resolve, direct_payment]', async () => {
    const env = createEmptyEnv('rc10-per-tx-step');
    installProofJurisdiction(env);
    const offerId = 'offer-rc10-cancel';
    const leftAccount = makeAccount(LEFT, [
      makeDelta(1, {
        offdelta: 100n * ONE_USDC,
        leftHold: 100n * ONE_USDC,
        leftCreditLimit: 500n * ONE_USDC,
        rightCreditLimit: 500n * ONE_USDC,
      }),
      makeDelta(3, {
        offdelta: -100n * ONE_USDC,
        leftCreditLimit: 500n * ONE_USDC,
        rightCreditLimit: 500n * ONE_USDC,
      }),
    ], 1);
    leftAccount.state.swapOffers = PersistentAccountStateMap.fromEntries('swapOffers', [[
      offerId,
      {
        offerId,
        makerIsLeft: true,
        giveTokenId: 1,
        giveTokenDecimals: 6,
        giveAmount: 100n * ONE_USDC,
        wantTokenId: 3,
        wantTokenDecimals: 6,
        wantAmount: 100n * ONE_USDC,
        maxFee: 0n,
        minNetReceive: 100n * ONE_USDC,
        priceTicks: ORDERBOOK_PRICE_SCALE,
        createdHeight: 1,
      },
    ]]);
    leftAccount.currentFrame.accountStateRoot = computeAccountStateRoot(leftAccount.state);
    leftAccount.currentFrame.stateHash = computeFrameHash(leftAccount.currentFrame);

    const leftState = makeEntityState(LEFT, forkAccountReplicaShell(leftAccount), {
      policy: { usdCreditLimitMinor: 50n * ONE_USD },
    });
    const frameTxs: AccountTx[] = [
      swapResolveTx({ offerId, giveTokenId: 1, wantTokenId: 3, giveAmount: 100n * ONE_USDC }, {
        giveAmount: 100n * ONE_USDC, wantAmount: 100n * ONE_USDC,
      }),
      {
        type: 'direct_payment',
        data: {
          tokenId: 1,
          amount: 100n * ONE_USDC,
          route: [LEFT],
          fromEntityId: RIGHT,
          toEntityId: LEFT,
          deliveryMode: 'direct',
        },
      },
    ];
    const baseCtx = createAccountConsensusContext(env, leftState);
    const ctx = {
      ...baseCtx,
      verifyHanko: async () => ({ valid: true, entityId: RIGHT }),
    };
    const draftOverlay = beginAccountTransition(forkAccountReplicaShell(leftAccount));
    const draftView = accountTransitionView(draftOverlay);
    for (const tx of frameTxs) {
      const applyRes = await applyAccountTx(draftView, tx, false, 1_010, 0, { consensusContext: ctx });
      expect(applyRes.ok).toBe(true);
    }
    const nextReplica = commitAccountTransition(draftOverlay, 'rc10-per-tx').account;
    expect(creditorRiskTransitionError(leftState, RIGHT, leftAccount, nextReplica)).toBeUndefined();
    const nextFrame: AccountFrame = {
      height: 2,
      timestamp: 1_010,
      jHeight: 0,
      accountTxs: frameTxs,
      prevFrameHash: leftAccount.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(nextReplica.state),
      stateHash: '',
    };
    nextFrame.stateHash = computeFrameHash(nextFrame);
    const proof = buildAccountProofBodyFromJurisdictions(ctx, nextReplica);
    const disputeHash = createDisputeProofHashWithNonce(
      nextReplica.state,
      proof.proofBodyHash,
      nextReplica.state.domain,
      1,
      false,
    );
    const inbound: Extract<AccountInput, { kind: 'ack_frame' }> = {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...leftAccount.state.domain },
      disputeConfig: { ...leftAccount.state.disputeConfig },
      watchSeed: leftAccount.state.watchSeed,
      proposal: {
        frame: nextFrame,
        frameHanko: HANKO,
        disputeHanko: {
          hash: disputeHash,
          hanko: HANKO,
          proofBodyHash: proof.proofBodyHash,
          proofNonce: 1,
          proposerIsLeft: false,
        },
      },
    };
    const security: AccountInputSecurityContext = {
      entityTimestamp: 1_010,
      finalizedJHeight: 0,
      owningEntityIsHub: true,
      verifyHanko: ctx.verifyHanko,
    };
    // Whole-frame check returns undefined because pre-frame swapOffers.size === 1, yet the
    // intermediate direct_payment step after swap_resolve(cancel) breaches the 50 USD cap.
    expect(ctx.validateLocalCreditorRisk(leftAccount, nextReplica)).toBeUndefined();
    const res = await applyAccountInput(ctx, forkAccountReplicaShell(leftAccount), inbound, security);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('EXPECTED_CREDIT_REFUSAL_RESPONSE');
    expect(res.response?.kind).toBe('dispute');
  });

  test('the policy fingerprint names every field of the record', () => {
    const fingerprint = (policy: Parameters<typeof normalizeAccountCreditPolicyRecord>[0]) =>
      formatCreditorPolicyFingerprint(normalizeAccountCreditPolicyRecord(policy, 1_000));
    expect(fingerprint({ usdCreditLimitMinor: 50_000n * ONE_USD, maxRebalanceFeeBps: 25, tokenHardLimits: { 10: 3n, 2: 1n } }))
      .toBe('usd=50000000000|fee=25|ts=1000|caps=2:1,10:3');
    expect(fingerprint({ usdCreditLimitMinor: null })).toBe('usd=null|fee=|ts=1000|caps=');
  });
});
