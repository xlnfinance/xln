import { provisionEntityEncryptionKey } from '../../../entity/auth/crypto';
import { getJurisdictionStackId } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { applyAccountInput } from '../../../account/consensus';
import { applyAccountTx } from '../../../account/tx/apply';
import { createAccountJClaimSession } from '../../../account/j-claims/j-claim-session';
import {
  buildCrossJurisdictionPullBinding,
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
  ceilDiv,
  creditorRiskTransitionError,
  DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS,
  DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
  DEFAULT_MAX_REBALANCE_FEE_BPS,
  evaluateAccountCreditorPolicy,
  formatCreditorPolicyFingerprint,
  normalizeAccountCreditPolicyRecord,
  normalizeObservedQuoteBooks,
  USD_CREDIT_MINOR_SCALE,
  valueOwnOrderbookTokenUsdMinor,
} from '../../../account/credit-policy';
import {
  buildWorkerCreditorPolicySnapshot,
  createWorkerCreditorPolicyHooks,
  decodeWorkerCreditorPolicySnapshot,
} from '../../../account/credit-policy/worker-snapshot';
import { checkAutoRebalance } from '../../../account/tx/handlers/rebalance/request-collateral';
import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';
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
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { registerSignerKey, verifyAccountSignature } from '../../../account/crypto';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { signEntityHashes } from '../../../hanko/signing';
import { hydrateEntityStateFromStorage, projectEntityCoreDoc } from '../../../node/storage/read/projections';
import { validateStorageEntityCoreDocValue } from '../../../node/storage/schema/schema-state-docs';
import { createEmptyEnv } from '../../../runtime';
import { TsAccountWorkerAuthority } from '../../../runtime/workers/account';
import { createJReplica } from '../../../scenarios/harness/boot';
import type { AccountFrame, AccountInput, AccountReplica, AccountTx, Delta } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import type { ObservedMarketQuoteBookRecord } from '../../../account/credit-policy/types';
import { HDNodeWallet } from 'ethers';
import { generateLazyEntityId } from '../../../entity/factory';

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
const WETH_LOT = getSwapLotScaleForDecimals(18);
const USD_ANCHORS = [
  { asset: 'USDC' as const, tokenId: 1, address: USDC_ADDR },
  { asset: 'WETH' as const, tokenId: 2, address: WETH_ADDR },
  { asset: 'USDT' as const, tokenId: 3, address: USDT_ADDR },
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
    leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
    rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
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
    withoutOrderbook?: boolean;
    wethAskLevels?: Array<{ ownerId: string; orderId: string; priceUsd: bigint; qtyWeth: bigint; placedAt?: number }>;
    policy?: {
      usdCreditLimitMinor: bigint | null;
      tokenHardLimits?: Record<number, bigint>;
      maxQuoteAgeMs?: number;
      maxRebalanceFeeBps?: number;
    };
    orderQuotePlacedAt?: Record<string, Record<string, number>>;
    observedQuoteBooks?: Record<string, ObservedMarketQuoteBookRecord>;
    isHub?: boolean;
    validator?: string;
  } = {},
): EntityState => {
  const counterpartyId = account.state.leftEntity === entityId ? account.state.rightEntity : account.state.leftEntity;
  const timestamp = options.timestamp ?? 1_000;
  let orderbookExt: ReturnType<typeof createOrderbookExtState> | undefined;
  let orderQuotePlacedAt = options.orderQuotePlacedAt;
  if (!options.withoutOrderbook) {
    orderbookExt = createOrderbookExtState({
      entityId,
      name: 'TestBook',
      spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
      referenceTokenId: 1,
      usdQuoteAuthorityEntityId: entityId,
      minTradeSize: 0n,
      supportedPairs: ['1/2'],
    });
    if (options.wethAskLevels && options.wethAskLevels.length > 0) {
      let book = createBook({ bucketWidthTicks: 10_000n, maxOrders: 64, stpPolicy: 0 });
      const placed: Record<string, number> = {};
      for (const row of options.wethAskLevels) {
        const applied = applyCommand(book, {
          kind: 0,
          ownerId: row.ownerId,
          orderId: row.orderId,
          side: 1,
          tif: 0,
          postOnly: false,
          priceTicks: row.priceUsd * ORDERBOOK_PRICE_SCALE,
          qtyLots: row.qtyWeth / WETH_LOT,
        });
        book = applied.state;
        placed[row.orderId] = row.placedAt ?? timestamp;
      }
      orderbookExt.books.set('1/2', book);
      orderbookExt.pairDimensions.set('1/2', { baseTokenDecimals: 18, quoteTokenDecimals: 6 });
      orderQuotePlacedAt = { '1/2': placed, ...(orderQuotePlacedAt ?? {}) };
    }
  }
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
    ...(orderbookExt ? { orderbookExt } : {}),
    ...(options.policy
      ? {
          accountCreditPolicies: {
            [counterpartyId]: normalizeAccountCreditPolicyRecord(options.policy, timestamp),
          },
        }
      : {}),
    ...(orderQuotePlacedAt ? { orderQuotePlacedAt } : {}),
    ...(options.observedQuoteBooks ? { observedQuoteBooks: options.observedQuoteBooks } : {}),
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
  return createWorkerCreditorPolicyHooks(state.entityId, state.timestamp, snapshot);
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
  test('worker enforces a shared USD cap across USDC and WETH, including stale quotes and repayments', () => {
    const balances = (usdc: bigint, weth: bigint) => [
      makeDelta(1, { offdelta: usdc, rightCreditLimit: 100_000n * ONE_USDC }),
      makeDelta(2, { offdelta: weth, rightCreditLimit: 10n * ONE_WETH }),
    ];
    const initial = makeAccount(LEFT, balances(47_500n * ONE_USDC, 0n));
    const state = makeEntityState(LEFT, initial, {
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE, maxQuoteAgeMs: 1_000, maxRebalanceFeeBps: 25 },
      wethAskLevels: [
        { ownerId: RIGHT, orderId: 'self', priceUsd: 1n, qtyWeth: ONE_WETH, placedAt: 4_990 },
        { ownerId: THIRD, orderId: 'market', priceUsd: 2_500n, qtyWeth: 2n * ONE_WETH, placedAt: 4_500 },
      ],
    });
    const cap = withDeltas(initial, balances(47_500n * ONE_USDC, ONE_WETH));
    const excess = withDeltas(initial, balances(47_500n * ONE_USDC + 1n, ONE_WETH));
    const worker = workerChecks(state);
    expect(worker.resolveMaxRebalanceFeeBps?.(RIGHT)).toBe(25);
    expect(worker.validateLocalCreditorRisk?.(initial, cap)).toBeUndefined();
    expect(worker.validateLocalCreditorRisk?.(initial, excess)).toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
    const stale = workerChecks({ ...state, timestamp: 5_501 });
    expect(stale.validateLocalCreditorRisk?.(initial, cap)).toContain('ACCOUNT_CREDIT_POLICY_QUOTE_STALE');
    expect(stale.validateLocalCreditorRisk?.(excess, cap)).toBeUndefined();
  });

  test('enforces exact micro-USD ceiling, dust +1 rejection, and left/right symmetry', () => {
    for (const creditorId of [LEFT, RIGHT] as const) {
      const sign = creditorId === LEFT ? 1n : -1n;
      const before = makeAccount(creditorId, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC, leftCreditLimit: 200n * ONE_USDC })]);
      const state = makeEntityState(creditorId, before, {
        policy: { usdCreditLimitMinor: 100n * USD_CREDIT_MINOR_SCALE },
      });
      const counterpartyId = creditorId === LEFT ? RIGHT : LEFT;

      const atCap = withDeltas(before, [
        makeDelta(1, { offdelta: sign * 100n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC, leftCreditLimit: 200n * ONE_USDC }),
      ]);
      expect(creditorRiskTransitionError(state, counterpartyId, before, atCap)).toBeUndefined();

      const overByDust = withDeltas(before, [
        makeDelta(1, { offdelta: sign * (100n * ONE_USDC + 1n), rightCreditLimit: 200n * ONE_USDC, leftCreditLimit: 200n * ONE_USDC }),
      ]);
      expect(creditorRiskTransitionError(state, counterpartyId, before, overByDust))
        .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');

      const hooks = workerChecks(state);
      expect(hooks.validateLocalCreditorRisk?.(before, atCap)).toBeUndefined();
      expect(hooks.validateLocalCreditorRisk?.(before, overByDust))
        .toBe(creditorRiskTransitionError(state, counterpartyId, before, overByDust));

      const evaluation = evaluateAccountCreditorPolicy(state, counterpartyId, overByDust);
      expect(evaluation.status).toBe('over_usd_limit');
      expect(evaluation.reduceOnly).toBe(true);
      expect(evaluation.usdUsedMinor).toBe(100n * USD_CREDIT_MINOR_SCALE + 1n);
      expect(evaluation.usdRemainingMinor).toBe(0n);
      expect(evaluation.maxRebalanceFeeBps).toBe(DEFAULT_MAX_REBALANCE_FEE_BPS);
      expect(evaluation.maxQuoteAgeMs).toBe(DEFAULT_CREDITOR_MAX_QUOTE_AGE_MS);
    }
  });

  test('never nets opposite-direction debt across tokens', () => {
    const before = makeAccount(LEFT, [
      makeDelta(1, { offdelta: -500n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
      makeDelta(3, { offdelta: 0n, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    const state = makeEntityState(LEFT, before, {
      policy: { usdCreditLimitMinor: 100n * USD_CREDIT_MINOR_SCALE },
    });
    const after = withDeltas(before, [
      makeDelta(1, { offdelta: -500n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
      makeDelta(3, { offdelta: 101n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, after))
      .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
  });

  test('walks non-debtor depth levels, rejects debtor self-quotes, and blocks tiny fresh orders from refreshing stale ones', () => {
    const account = makeAccount(LEFT, [makeDelta(2, { rightCreditLimit: 10n * ONE_WETH })]);
    const withDepth = makeEntityState(LEFT, account, {
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: 7_000n * USD_CREDIT_MINOR_SCALE, maxQuoteAgeMs: 1_000 },
      wethAskLevels: [
        { ownerId: RIGHT, orderId: 'debtor-spoof', priceUsd: 1n, qtyWeth: 5n * ONE_WETH, placedAt: 4_900 },
        { ownerId: THIRD, orderId: 'mm-1', priceUsd: 2_000n, qtyWeth: ONE_WETH, placedAt: 4_500 },
        { ownerId: LEFT, orderId: 'own-2', priceUsd: 3_000n, qtyWeth: ONE_WETH, placedAt: 4_600 },
      ],
    });
    const valued = valueOwnOrderbookTokenUsdMinor(withDepth, 2, (3n * ONE_WETH) / 2n, 1_000, RIGHT);
    expect(valued.status).toBe('quoted');
    expect(valued.usdMinor).toBe(3_500n * USD_CREDIT_MINOR_SCALE);

    const shallow = valueOwnOrderbookTokenUsdMinor(withDepth, 2, 3n * ONE_WETH, 1_000, RIGHT);
    expect(shallow.status).toBe('insufficient_quote_depth');
    expect(shallow.usdMinor).toBeNull();

    const tinyFreshPlusOld = makeEntityState(LEFT, account, {
      timestamp: 10_000,
      policy: { usdCreditLimitMinor: 7_000n * USD_CREDIT_MINOR_SCALE, maxQuoteAgeMs: 2_000 },
      wethAskLevels: [
        { ownerId: THIRD, orderId: 'stale-1', priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH, placedAt: 1_000 },
        { ownerId: THIRD, orderId: 'tiny-fresh', priceUsd: 2_000n, qtyWeth: ONE_WETH / 100n, placedAt: 9_900 },
      ],
    });
    const stale = valueOwnOrderbookTokenUsdMinor(tinyFreshPlusOld, 2, ONE_WETH, 2_000, RIGHT);
    expect(stale.status).toBe('stale_quote');
    expect(stale.usdMinor).toBeNull();

    const futureQuote = makeEntityState(LEFT, account, {
      timestamp: 10_000,
      wethAskLevels: [{ ownerId: THIRD, orderId: 'future', priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH, placedAt: 10_001 }],
    });
    expect(valueOwnOrderbookTokenUsdMinor(futureQuote, 2, ONE_WETH, undefined, RIGHT).status).toBe('stale_quote');

    const debtorOnlyBook = makeEntityState(LEFT, account, {
      policy: { usdCreditLimitMinor: 7_000n * USD_CREDIT_MINOR_SCALE },
      wethAskLevels: [{ ownerId: RIGHT, orderId: 'debtor-only', priceUsd: 1n, qtyWeth: 5n * ONE_WETH }],
    });
    expect(valueOwnOrderbookTokenUsdMinor(debtorOnlyBook, 2, ONE_WETH, undefined, RIGHT).status).toBe('missing_quote');
    expect(ceilDiv(1n, 2n)).toBe(1n);
  });

  test('ordinary client without orderbookExt enforces 50k USD WETH ceiling via observed quotes and rejects debtor self-quotes', () => {
    const clientWallet = HDNodeWallet.createRandom();
    const signerId = clientWallet.address.toLowerCase();
    const clientId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const hubAccount: AccountReplica = {
      ...makeAccount(RIGHT, [makeDelta(2, { rightCreditLimit: 30n * ONE_WETH })]),
    };
    const hubState = makeEntityState(RIGHT, hubAccount, {
      timestamp: 10_000,
      wethAskLevels: [
        { ownerId: THIRD, orderId: 'mm-weth-ask', priceUsd: 2_500n, qtyWeth: 50n * ONE_WETH, placedAt: 9_000 },
        { ownerId: RIGHT, orderId: 'hub-self', priceUsd: 1n, qtyWeth: 50n * ONE_WETH, placedAt: 9_500 },
      ],
    });
    const clientLeft = clientId < RIGHT ? clientId : RIGHT;
    const clientRight = clientId < RIGHT ? RIGHT : clientId;
    const clientSign = clientId === clientLeft ? 1n : -1n;
    const clientAccount = makeAccount(clientId, [
      makeDelta(1, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { rightCreditLimit: 30n * ONE_WETH, leftCreditLimit: 30n * ONE_WETH }),
      makeDelta(3, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
    ]);
    clientAccount.state = { ...clientAccount.state, leftEntity: clientLeft, rightEntity: clientRight };
    clientAccount.proofHeader = { ...clientAccount.proofHeader, fromEntity: clientId, toEntity: RIGHT };
    const clientState = makeEntityState(clientId, clientAccount, {
      timestamp: 10_000,
      withoutOrderbook: true,
      isHub: false,
      validator: signerId,
    });
    const env = createEmptyEnv('ordinary-client-weth');
    env.runtimeSeed = 'test-seed';
    env.state.eReplicas.set(`${RIGHT}:hub`, {
      entityId: RIGHT,
      signerId: 'hub',
      entityEncPubKey: ENC_KEY,
      state: hubState,
      mempool: [],
    } as never);
    registerSignerKey(env, signerId, Buffer.from(clientWallet.privateKey.slice(2), 'hex'));
    void verifyAccountSignature;

    const prepared = prepareLocallyAuthoredEntityTxs(env, clientState, signerId, [{
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
        maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
      },
    }]);
    const cmd = prepared[0]!;
    if (cmd.type !== 'entityCommand') throw new Error('EXPECTED_ENTITY_COMMAND');
    const wrapped = cmd.data.txs[0]!;
    const policyTx = wrapped.type === 'propose' && wrapped.data.action.type === 'entity_transaction'
      ? wrapped.data.action.data.txs[0]!
      : wrapped;
    if (policyTx.type !== 'setAccountCreditPolicy') throw new Error(`EXPECTED_POLICY_TX:${policyTx.type}`);
    expect(policyTx.data.observedQuotes?.['1/2']?.asks.some(order => order.ownerId === RIGHT)).toBe(false);
    expect(policyTx.data.observedQuotes?.['1/2']?.asks.some(order => order.ownerId === THIRD)).toBe(true);

    const updatedClient = handleSetAccountCreditPolicyEntityTx(clientState, policyTx).newState;
    expect(updatedClient.orderbookExt).toBeUndefined();

    const atCap = withDeltas(clientAccount, [
      makeDelta(1, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { offdelta: clientSign * 20n * ONE_WETH, rightCreditLimit: 30n * ONE_WETH, leftCreditLimit: 30n * ONE_WETH }),
      makeDelta(3, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
    ]);
    expect(creditorRiskTransitionError(updatedClient, RIGHT, clientAccount, atCap)).toBeUndefined();

    const overCap = withDeltas(clientAccount, [
      makeDelta(1, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { offdelta: clientSign * (20n * ONE_WETH + 1n), rightCreditLimit: 30n * ONE_WETH, leftCreditLimit: 30n * ONE_WETH }),
      makeDelta(3, { rightCreditLimit: 50_000n * ONE_USDC, leftCreditLimit: 50_000n * ONE_USDC }),
    ]);
    const clientHooks = workerChecks(updatedClient);
    expect(clientHooks.validateLocalCreditorRisk?.(clientAccount, atCap)).toBeUndefined();
    expect(clientHooks.validateLocalCreditorRisk?.(clientAccount, overCap))
      .toBe(creditorRiskTransitionError(updatedClient, RIGHT, clientAccount, overCap));
    expect(creditorRiskTransitionError(updatedClient, RIGHT, clientAccount, overCap))
      .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
  });

  test('reports depth-clamped additionalCreditMinor and availableReceiveMinor instead of raw credit limits', () => {
    const account = makeAccount(LEFT, [
      makeDelta(1, { offdelta: 40_000n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
      makeDelta(2, { offdelta: 0n, rightCreditLimit: 20n * ONE_WETH }),
      makeDelta(3, { offdelta: -500n * ONE_USDC, rightCreditLimit: 50_000n * ONE_USDC }),
    ]);
    const state = makeEntityState(LEFT, account, {
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR, maxQuoteAgeMs: 10_000 },
      wethAskLevels: [
        { ownerId: THIRD, orderId: 'mm-ask', priceUsd: 2_500n, qtyWeth: 20n * ONE_WETH, placedAt: 4_500 },
      ],
    });
    const evaluation = evaluateAccountCreditorPolicy(state, RIGHT, account);
    expect(evaluation.status).toBe('ok');
    expect(evaluation.usdUsedMinor).toBe(40_000n * USD_CREDIT_MINOR_SCALE);
    expect(evaluation.usdRemainingMinor).toBe(10_000n * USD_CREDIT_MINOR_SCALE);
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

  test('allows repayments, risk reduction, own funds, and already-reserved work even when over cap or missing quotes', () => {
    const before = makeAccount(LEFT, [
      makeDelta(2, { offdelta: 2n * ONE_WETH, rightCreditLimit: 10n * ONE_WETH, rightHold: ONE_WETH }),
    ]);
    const state = makeEntityState(LEFT, before, {
      policy: { usdCreditLimitMinor: 10n * USD_CREDIT_MINOR_SCALE, tokenHardLimits: { 2: ONE_WETH } },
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
      policy: { usdCreditLimitMinor: 100n * USD_CREDIT_MINOR_SCALE },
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
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
    });
    const ctx = {
      ...createAccountConsensusContext(env, undefined, state),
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
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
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
    const baseCtx = createAccountConsensusContext(env, undefined, leftState);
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
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
    });
    const genesisCtx = {
      ...createAccountConsensusContext(env, undefined, genesisState),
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
    expect(() => handleExtendCreditEntityTx(state, {
      type: 'extendCredit',
      data: { counterpartyEntityId: RIGHT, tokenId: 1, amount: 150n * ONE_USDC },
    })).toThrow('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED');

    const lowered = handleExtendCreditEntityTx(state, {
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

  test('persists policy, per-order timestamps, and observed quote books across storage and commits them into Entity state root', () => {
    const account = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 100n * ONE_USDC })]);
    const baseState = makeEntityState(LEFT, account, { timestamp: 2_000 });
    const observed: Record<string, ObservedMarketQuoteBookRecord> = {
      '1/2': {
        pairId: '1/2',
        baseTokenDecimals: 18,
        quoteTokenDecimals: 6,
        bids: [],
        asks: [{
          orderId: `${THIRD}:ask-1`,
          ownerId: THIRD,
          priceTicks: (2_500n * ORDERBOOK_PRICE_SCALE).toString(),
          qtyLots: '1000000',
          placedAt: 1_900,
        }],
      },
    };
    const updated = handleSetAccountCreditPolicyEntityTx(baseState, {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 250n * USD_CREDIT_MINOR_SCALE,
        tokenHardLimits: { 1: 100n * ONE_USDC, 2: 0n },
        maxQuoteAgeMs: 5_000,
        maxRebalanceFeeBps: 25,
        observedQuotes: observed,
      },
    }).newState;
    updated.orderQuotePlacedAt = { '1/2': { 'order-1': 1_900 } };

    expect(computeCanonicalEntityConsensusStateHashCold(updated))
      .not.toBe(computeCanonicalEntityConsensusStateHashCold(baseState));

    const core = validateStorageEntityCoreDocValue(projectEntityCoreDoc(updated));
    const hydrated = hydrateEntityStateFromStorage({
      core,
      accounts: new Map([[RIGHT, account]]),
      books: new Map(),
    });
    expect(computeCanonicalEntityConsensusStateHashCold(hydrated))
      .toBe(computeCanonicalEntityConsensusStateHashCold(updated));
    expect(hydrated.accountCreditPolicies?.[RIGHT]).toEqual({
      usdCreditLimitMinor: (250n * USD_CREDIT_MINOR_SCALE).toString(),
      tokenHardLimits: { '1': (100n * ONE_USDC).toString(), '2': '0' },
      maxQuoteAgeMs: 5_000,
      maxRebalanceFeeBps: 25,
      observedQuotes: observed,
      updatedAt: 2_000,
    });
    expect(hydrated.orderQuotePlacedAt).toEqual({ '1/2': { 'order-1': 1_900 } });
    expect(hydrated.observedQuoteBooks).toBeUndefined();

    const evaluation = evaluateAccountCreditorPolicy(hydrated, RIGHT);
    expect(evaluation.status).toBe('ok');
    expect(evaluation.usdCreditLimitMinor).toBe(250n * USD_CREDIT_MINOR_SCALE);
    expect(evaluation.maxRebalanceFeeBps).toBe(25);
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

    const observedQuotes: Record<string, ObservedMarketQuoteBookRecord> = {
      '1/2': {
        pairId: '1/2',
        baseTokenDecimals: 18,
        quoteTokenDecimals: 6,
        bids: [],
        asks: [{
          orderId: `${THIRD}:ask-1`,
          ownerId: THIRD,
          priceTicks: (2_500n * ORDERBOOK_PRICE_SCALE).toString(),
          qtyLots: (50n * ONE_WETH / WETH_LOT).toString(),
          placedAt: 1_900,
        }],
      },
    };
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
          deferProposal: false,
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
                observedQuotes,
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
      withoutOrderbook: true,
      isHub: false,
      validator: clientSigner,
      policy: {
        usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
        maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
      },
      observedQuoteBooks: observedQuotes,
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
        deferProposal: false,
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
    } finally {
      await inboundAuthority.close();
    }
  });

  test('counterexample: rejects spoofed decimals, non-canonical pairId, duplicate orderId, and searches > 2^64 WETH', () => {
    const account = makeAccount(LEFT, [
      makeDelta(1, { rightCreditLimit: 100_000n * ONE_USDC }),
      makeDelta(2, { rightCreditLimit: 40n * ONE_WETH }),
    ]);
    const state = makeEntityState(LEFT, account, {
      withoutOrderbook: true,
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: 62_500n * USD_CREDIT_MINOR_SCALE },
      observedQuoteBooks: {
        '1/2': {
          pairId: '1/2',
          baseTokenDecimals: 18,
          quoteTokenDecimals: 6,
          bids: [],
          asks: [{ orderId: 'weth-ask', ownerId: THIRD, priceTicks: (2_500n * ORDERBOOK_PRICE_SCALE).toString(), qtyLots: ((50n * ONE_WETH) / WETH_LOT).toString(), placedAt: 4_900 }],
        },
      },
    });
    const baseQuote: ObservedMarketQuoteBookRecord = {
      pairId: '1/2',
      baseTokenDecimals: 18,
      quoteTokenDecimals: 6,
      bids: [],
      asks: [{ orderId: 'dup-1', ownerId: THIRD, priceTicks: '2500000000', qtyLots: '100', placedAt: 4_900 }],
    };
    expect(() => handleSetAccountCreditPolicyEntityTx(state, {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE,
        observedQuotes: { '1/2': { ...baseQuote, baseTokenDecimals: 6 } },
      },
    })).toThrow('OBSERVED_QUOTES_DECIMALS_MISMATCH:1/2');
    expect(() => handleSetAccountCreditPolicyEntityTx(state, {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE,
        observedQuotes: { '2/1': { ...baseQuote, pairId: '2/1' } },
      },
    })).toThrow('OBSERVED_QUOTES_PAIR_NON_CANONICAL:2/1');
    expect(() => handleSetAccountCreditPolicyEntityTx(state, {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE,
        observedQuotes: {
          '1/2': {
            ...baseQuote,
            bids: [{ orderId: 'DUP-1', ownerId: THIRD, priceTicks: '2400000000', qtyLots: '100', placedAt: 4_900 }],
          },
        },
      },
    })).toThrow('OBSERVED_QUOTES_DUPLICATE_ORDER:1/2:dup-1');

    const evaluation = evaluateAccountCreditorPolicy(state, RIGHT);
    const weth = evaluation.tokens.find(t => t.tokenId === 2);
    expect(weth?.additionalCreditMinor).toBe(25n * ONE_WETH);
  });

  test('defers only the payment above the observer’s USD cap and proposes the affordable one', async () => {
    // LEFT proposes payments to RIGHT. RIGHT is the creditor whose policy we evaluate.
    const deltas = [makeDelta(1, { leftCreditLimit: 500n * ONE_USDC, rightCreditLimit: 500n * ONE_USDC })];
    const account = makeAccount(LEFT, deltas);
    const creditor = makeEntityState(RIGHT, makeAccount(RIGHT, deltas), {
      timestamp: 2_000,
      policy: { usdCreditLimitMinor: 100n * USD_CREDIT_MINOR_SCALE },
    });
    account.mempool = [150n, 50n].map(amount => ({
      type: 'direct_payment',
      data: {
        tokenId: 1, amount: amount * ONE_USDC, route: [RIGHT],
        fromEntityId: LEFT, toEntityId: RIGHT, deliveryMode: 'direct',
      },
    }));
    const [overCap, affordable] = account.mempool;
    const env = createEmptyEnv('credit-policy-nonblocking-proposal');
    installProofJurisdiction(env);
    const context = createAccountConsensusContext(env, undefined, creditor);
    const proposal = await proposeAccountFrame(context, account, 2_000, 0);
    expect(proposal.outcome).toBe('proposed');
    expect(proposal.proposalDroppedTransactions).toMatchObject([{
      index: 0, disposition: 'deferred', code: 'ACCOUNT_CREDIT_POLICY_DEFERRED',
      message: expect.stringContaining('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED'),
    }]);
    expect(account.pendingFrame?.accountTxs).toEqual([affordable]);
    expect(account.mempool).toEqual([overCap]);
  });

  test('without committed references the worker preserves market precision but cannot price a loan', () => {
    const account = makeAccount(LEFT, [makeDelta(2, { rightCreditLimit: ONE_WETH })]);
    const observedQuoteBooks = normalizeObservedQuoteBooks({
      '1/2': {
        pairId: '1/2', baseTokenDecimals: 8, quoteTokenDecimals: 6, bids: [],
        asks: [{ orderId: 'depository-ask', ownerId: THIRD, priceTicks: '20000', qtyLots: '100000', placedAt: 900 }],
      },
    });
    const state = makeEntityState(LEFT, account, {
      observedQuoteBooks, policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
    });
    const view = { ...state, config: {} };
    const snapshot = decodeWorkerCreditorPolicySnapshot(buildWorkerCreditorPolicySnapshot(view), 'NO_REFS');
    expect(snapshot?.quoteBooks?.['1/2']?.baseTokenDecimals).toBe(8);
    expect(valueOwnOrderbookTokenUsdMinor(view, 2, 1n, undefined, RIGHT).status).toBe('missing_quote');
  });

  test('the selected book must match both committed precisions and cannot borrow depth from another book', () => {
    const account = makeAccount(LEFT, [makeDelta(2, { rightCreditLimit: ONE_WETH })]);
    const state = makeEntityState(LEFT, account, {
      wethAskLevels: [{ orderId: 'local', ownerId: THIRD, priceUsd: 2500n, qtyWeth: ONE_WETH }],
      policy: { usdCreditLimitMinor: 5000n * USD_CREDIT_MINOR_SCALE },
    });
    const wire = buildWorkerCreditorPolicySnapshot(state);
    const book = wire?.quoteBooks?.['1/2'];
    if (!book || !state.orderbookExt) throw new Error('EXPECTED_LOCAL_BOOK');
    expect(valueOwnOrderbookTokenUsdMinor(state, 2, ONE_WETH, undefined, RIGHT).usdMinor).toBe(2500n * USD_CREDIT_MINOR_SCALE);
    for (const bad of [{ ...book, baseTokenDecimals: 8 }, { ...book, quoteTokenDecimals: 8 }]) {
      const quoteBooks = { '1/2': bad };
      const observed = { config: state.config, entityId: LEFT, timestamp: state.timestamp, observedQuoteBooks: quoteBooks };
      expect(valueOwnOrderbookTokenUsdMinor(observed, 2, ONE_WETH, undefined, RIGHT).status).toBe('missing_quote');
      expect(() => decodeWorkerCreditorPolicySnapshot({ ...wire, quoteBooks }, 'MISMATCH')).toThrow('DECIMALS_MISMATCH');
      state.orderbookExt.pairDimensions.set('1/2', bad);
      const mixed = { ...state, observedQuoteBooks: { '1/2': book } };
      expect(valueOwnOrderbookTokenUsdMinor(mixed, 2, ONE_WETH, undefined, RIGHT).status).toBe('missing_quote');
      expect(buildWorkerCreditorPolicySnapshot(mixed)?.quoteBooks).toBeUndefined();
    }
  });

  test('supports Depository-local unanchored token decimals across normalization, worker snapshot, and valuation', () => {
    const customJurisdiction = {
      usdReferenceTokens: [
        { asset: 'USDC' as const, tokenId: 1, address: '0x0000000000000000000000000000000000000001' },
      ],
    };
    const customLot = getSwapLotScaleForDecimals(6);
    const customBook: ObservedMarketQuoteBookRecord = {
      pairId: '1/2',
      baseTokenDecimals: 6,
      quoteTokenDecimals: 6,
      bids: [],
      asks: [
        {
          orderId: 'custom-slot2-ask',
          ownerId: THIRD,
          priceTicks: (2n * ORDERBOOK_PRICE_SCALE).toString(),
          qtyLots: ((100n * ONE_USDC) / customLot).toString(),
          placedAt: 4_900,
        },
      ],
    };
    const normalized = normalizeObservedQuoteBooks({ '1/2': customBook }, customJurisdiction);
    expect(normalized['1/2']?.baseTokenDecimals).toBe(6);
    const before = makeAccount(LEFT, [makeDelta(2, { rightCreditLimit: 100n * ONE_USDC })]);
    const state = makeEntityState(LEFT, before, {
      withoutOrderbook: true,
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
      observedQuoteBooks: normalized,
    });
    state.config = { ...state.config, jurisdiction: { ...state.config.jurisdiction, ...customJurisdiction } };
    const snapshot = buildWorkerCreditorPolicySnapshot(state);
    expect(snapshot).toBeDefined();
    const decoded = decodeWorkerCreditorPolicySnapshot(snapshot, 'CUSTOM_DEPOSITORY');
    expect(decoded).toBeDefined();
    if (!decoded) throw new Error('EXPECTED_DECODED_SNAPSHOT');
    expect(decoded.quoteBooks?.['1/2']?.baseTokenDecimals).toBe(6);
    const afterOk = withDeltas(before, [makeDelta(2, { offdelta: 25n * ONE_USDC, rightCreditLimit: 100n * ONE_USDC })]);
    const afterOver = withDeltas(before, [makeDelta(2, { offdelta: 26n * ONE_USDC, rightCreditLimit: 100n * ONE_USDC })]);
    const mainVal = valueOwnOrderbookTokenUsdMinor(state, 2, 25n * ONE_USDC, undefined, RIGHT);
    expect(mainVal.status).toBe('quoted');
    expect(mainVal.usdMinor).toBe(50n * USD_CREDIT_MINOR_SCALE);
    const hooks = createWorkerCreditorPolicyHooks(LEFT, state.timestamp, decoded);
    expect(hooks.validateLocalCreditorRisk?.(before, afterOk)).toBeUndefined();
    expect(creditorRiskTransitionError(state, RIGHT, before, afterOk)).toBeUndefined();
    expect(hooks.validateLocalCreditorRisk?.(before, afterOver))
      .toBe(creditorRiskTransitionError(state, RIGHT, before, afterOver));
    expect(creditorRiskTransitionError(state, RIGHT, before, afterOver))
      .toContain('ACCOUNT_CREDIT_POLICY_USD_LIMIT_EXCEEDED');
  });

  test('portfolio-wide over_token_hard_limit makes other tokens reduce-only and preserves localReferenceTokenId in worker snapshot', () => {
    const before = makeAccount(LEFT, [
      makeDelta(1, { offdelta: 100n * ONE_USDC, rightCreditLimit: 10_000n * ONE_USDC }),
      makeDelta(2, { offdelta: 2n * ONE_WETH, rightCreditLimit: 10n * ONE_WETH }),
    ]);
    const state = makeEntityState(LEFT, before, {
      withoutOrderbook: true,
      timestamp: 5_000,
      policy: {
        usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE,
        tokenHardLimits: { 2: ONE_WETH },
      },
      wethAskLevels: [{ orderId: 'weth-ask-1', ownerId: THIRD, priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH }],
    });
    const growUsdc = withDeltas(before, [
      makeDelta(1, { offdelta: 200n * ONE_USDC, rightCreditLimit: 10_000n * ONE_USDC }),
      makeDelta(2, { offdelta: 2n * ONE_WETH, rightCreditLimit: 10n * ONE_WETH }),
    ]);
    expect(creditorRiskTransitionError(state, RIGHT, before, growUsdc))
      .toContain('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=2');

    // With usdCreditLimitMinor: null, token hard limit still triggers reduceOnly above cap.
    const nullUsdState = makeEntityState(LEFT, before, {
      withoutOrderbook: true,
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: null, tokenHardLimits: { 2: ONE_WETH } },
    });
    const evalNull = evaluateAccountCreditorPolicy(nullUsdState, RIGHT);
    expect(evalNull.reduceOnly).toBe(true);
    expect(evalNull.tokens.every(t => t.additionalCreditMinor === 0n)).toBe(true);

    // With usdCreditLimitMinor: null and debt BELOW token hard limits, stale/missing
    // USD quotes must NOT trigger reduceOnly (matches consensus admission).
    const nullUsdBelowCap = makeEntityState(LEFT, makeAccount(LEFT, [
      makeDelta(2, { offdelta: ONE_WETH / 2n, rightCreditLimit: 10n * ONE_WETH }),
    ]), {
      withoutOrderbook: true,
      timestamp: 400_001,
      policy: { usdCreditLimitMinor: null, tokenHardLimits: { 2: ONE_WETH } },
      wethAskLevels: [{ orderId: 'weth-stale-1', ownerId: THIRD, priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH, placedAt: 100_000 }],
    });
    const evalNullStaleOk = evaluateAccountCreditorPolicy(nullUsdBelowCap, RIGHT);
    expect(evalNullStaleOk.status).toBe('ok');
    expect(evalNullStaleOk.reduceOnly).toBe(false);

    // Worker snapshot must carry localReferenceTokenId when orderbookExt is absent.
    const withLocalRef = { ...state, localReferenceTokenId: 3 };
    const snap = buildWorkerCreditorPolicySnapshot(withLocalRef);
    expect(snap?.referenceTokenId).toBe(3);
  });

  test('isolates observedQuotes per counterparty independently of multi-hub onboarding order', () => {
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
      ...makeEntityState(LEFT, accountA, { withoutOrderbook: true, timestamp: 5_000 }),
      accounts: PersistentEntityAccountMap.fromEntries(
        [[hubA, accountA], [hubB, accountB]],
        LEFT,
        computeEntityAccountValueHash,
      ),
    };
    const bookFor = (priceUsd: bigint, tag: string) => ({
      '1/2': {
        pairId: '1/2',
        baseTokenDecimals: 18,
        quoteTokenDecimals: 6,
        bids: [],
        asks: [{
          orderId: `${THIRD}:ask-${tag}`,
          ownerId: THIRD,
          priceTicks: (priceUsd * ORDERBOOK_PRICE_SCALE).toString(),
          qtyLots: '5000000',
          placedAt: 4_900,
        }],
      },
    });
    const configure = (state: EntityState, hub: string, priceUsd: bigint, tag: string) =>
      handleSetAccountCreditPolicyEntityTx(state, {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: hub,
          usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE,
          observedQuotes: bookFor(priceUsd, tag),
        },
      }).newState;

    const ab = configure(configure(baseState, hubA, 2_000n, 'a'), hubB, 1_000n, 'b');
    const ba = configure(configure(baseState, hubB, 1_000n, 'b'), hubA, 2_000n, 'a');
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
      const snapshot = buildWorkerCreditorPolicySnapshot(state);
      expect(snapshot).toBeDefined();
      const decoded = decodeWorkerCreditorPolicySnapshot(snapshot, 'MULTI_HUB');
      if (!decoded) throw new Error('EXPECTED_DECODED_MULTI_HUB');
      const hooks = createWorkerCreditorPolicyHooks(LEFT, state.timestamp, decoded);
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
      withoutOrderbook: true,
      timestamp: 5_000,
      policy: {
        usdCreditLimitMinor: null,
        tokenHardLimits: { 1: 100n, 2: 1_000n },
      },
    });
    expect(creditorRiskTransitionError(state, RIGHT, before, after))
      .toContain('ACCOUNT_CREDIT_POLICY_TOKEN_CAP_EXCEEDED:token=1:risk=101:limit=100');
  });

  test('RC5: prepareLocallyAuthoredEntityTxs only reads observed quotes from exact counterparty hub', () => {
    const hubA = `0x${'aa'.repeat(32)}`;
    const hubB = `0x${'bb'.repeat(32)}`;
    const clientWallet = HDNodeWallet.createRandom();
    const signerId = clientWallet.address.toLowerCase();
    const clientId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const clientState = makeEntityState(clientId, makeAccount(clientId, [makeDelta(1, { rightCreditLimit: 10_000n })]), {
      withoutOrderbook: true,
      isHub: false,
      timestamp: 5_000,
      validator: signerId,
    });
    const hubAState = makeEntityState(hubA, makeAccount(hubA, [makeDelta(1, { rightCreditLimit: 10_000n })]), {
      timestamp: 5_000,
      wethAskLevels: [{ orderId: `${THIRD}:ask-a`, ownerId: THIRD, priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH, placedAt: 4_900 }],
    });
    const hubBState = makeEntityState(hubB, makeAccount(hubB, [makeDelta(1, { rightCreditLimit: 10_000n })]), {
      withoutOrderbook: true,
      timestamp: 5_000,
    });
    const env = createEmptyEnv('rc5-exact-hub-quotes');
    env.runtimeSeed = 'test-seed';
    env.state.eReplicas.set(`${hubA}:hub-a`, { entityId: hubA, signerId: 'hub-a', state: hubAState, mempool: [] } as never);
    env.state.eReplicas.set(`${hubB}:hub-b`, { entityId: hubB, signerId: 'hub-b', state: hubBState, mempool: [] } as never);
    registerSignerKey(env, signerId, Buffer.from(clientWallet.privateKey.slice(2), 'hex'));

    const prepared = prepareLocallyAuthoredEntityTxs(env, clientState, signerId, [{
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: hubB,
        usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
        maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
      },
    }]);
    const cmd = prepared[0]!;
    if (cmd.type !== 'entityCommand') throw new Error('EXPECTED_ENTITY_COMMAND');
    const wrapped = cmd.data.txs[0]!;
    const policyTx = wrapped.type === 'propose' && wrapped.data.action.type === 'entity_transaction'
      ? wrapped.data.action.data.txs[0]!
      : wrapped;
    if (policyTx.type !== 'setAccountCreditPolicy') throw new Error(`EXPECTED_POLICY_TX:${policyTx.type}`);
    expect(policyTx.data.observedQuotes).toBeUndefined();
  });

  test('RC6: USD reduceOnly blocks clearing stale debt while adding new debt, and rejects future placedAt', () => {
    const staleBefore = makeAccount(LEFT, [
      makeDelta(2, { offdelta: ONE_WETH, rightCreditLimit: 10n * ONE_WETH }),
      makeDelta(1, { offdelta: 0n, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    const clearedAndNewDebt = withDeltas(staleBefore, [
      makeDelta(2, { offdelta: 0n, rightCreditLimit: 10n * ONE_WETH }),
      makeDelta(1, { offdelta: 50n * ONE_USDC, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    const clearedOnly = withDeltas(staleBefore, [
      makeDelta(2, { offdelta: 0n, rightCreditLimit: 10n * ONE_WETH }),
      makeDelta(1, { offdelta: 0n, rightCreditLimit: 200n * ONE_USDC }),
    ]);
    const staleState = makeEntityState(LEFT, staleBefore, {
      timestamp: 10_000,
      policy: { usdCreditLimitMinor: 100n * USD_CREDIT_MINOR_SCALE, maxQuoteAgeMs: 1_000 },
      wethAskLevels: [{ ownerId: THIRD, orderId: 'stale-weth', priceUsd: 2_000n, qtyWeth: 5n * ONE_WETH, placedAt: 1_000 }],
    });
    expect(creditorRiskTransitionError(staleState, RIGHT, staleBefore, clearedAndNewDebt))
      .toContain('ACCOUNT_CREDIT_POLICY_QUOTE_STALE_QUOTE:token=2');
    expect(creditorRiskTransitionError(staleState, RIGHT, staleBefore, clearedOnly)).toBeUndefined();

    expect(() => normalizeObservedQuoteBooks({
      '1/2': {
        pairId: '1/2',
        baseTokenDecimals: 18,
        quoteTokenDecimals: 6,
        bids: [],
        asks: [{
          orderId: 'future-order',
          ownerId: THIRD,
          priceTicks: '2000000000',
          qtyLots: '5000000',
          placedAt: 1_000_001,
        }],
      },
    }, undefined, 1_000_000)).toThrow('OBSERVED_QUOTES_ORDER_INVALID:1/2');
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
    const baseCtx = createAccountConsensusContext(env, undefined, state);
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

    const state1 = handleSetAccountCreditPolicyEntityTx(state0, {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: RIGHT,
        usdCreditLimitMinor: 50_000_000_000n,
        expectedPolicyFingerprint: eval0.policyFingerprint,
      },
    }).newState;
    const eval1 = evaluateAccountCreditorPolicy(state1, RIGHT);
    expect(eval1.policyFingerprint).not.toBe('unconfigured');

    const state2 = handleSetAccountCreditPolicyEntityTx(
      { ...state1, timestamp: state1.timestamp + 1_000 },
      {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 0n,
          expectedPolicyFingerprint: eval1.policyFingerprint,
        },
      },
    ).newState;
    expect(() =>
      handleSetAccountCreditPolicyEntityTx(state2, {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 50_000_000_000n,
          expectedPolicyFingerprint: eval1.policyFingerprint,
        },
      }),
    ).toThrow('ACCOUNT_CREDIT_POLICY_STALE_REVISION');
  });

  test('RC10: rejects incoming cross_pull_lock above USD cap without signing a refusal proof', async () => {
    const env = createEmptyEnv('rc10-cross-pull-lock');
    installProofJurisdiction(env);
    const leftAccount = makeAccount(LEFT, [makeDelta(1, { rightCreditLimit: 200n * ONE_USDC })], 1);
    const leftState = makeEntityState(LEFT, forkAccountReplicaShell(leftAccount), {
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
    });
    const sourceJ = { name: 'j1', chainId: 31_337, depositoryAddress: DEPOSITORY, entityRegistryAddress: REGISTRY };
    const targetJ = { name: 'j2', chainId: 31_338, depositoryAddress: DEPOSITORY, entityRegistryAddress: REGISTRY };
    const signerA = `0x${'31'.repeat(20)}`;
    const signerB = `0x${'32'.repeat(20)}`;
    const signerC = `0x${'33'.repeat(20)}`;
    const signerD = `0x${'34'.repeat(20)}`;
    const intent: CrossJurisdictionSwapRoute = {
      orderId: 'rc10-pull-order',
      makerEntityId: RIGHT,
      hubEntityId: LEFT,
      sourceSignerId: signerA,
      sourceHubSignerId: signerB,
      targetHubSignerId: signerC,
      targetSignerId: signerD,
      source: { jurisdiction: getJurisdictionStackId(sourceJ), entityId: RIGHT, counterpartyEntityId: LEFT, tokenId: 1, amount: 60n * ONE_USDC },
      target: { jurisdiction: getJurisdictionStackId(targetJ), entityId: THIRD, counterpartyEntityId: LEFT, tokenId: 1, amount: 60n * ONE_USDC },
      sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      targetDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
      status: 'intent',
      createdAt: 1_000,
      updatedAt: 1_000,
      expiresAt: 61_000,
    };
    const route = withCanonicalCrossJurisdictionRouteHash({
      ...buildPreparedCrossJurisdictionRoute(intent, { runtimeSeed: 'rc10-seed', now: 1_000 }),
      status: 'resting',
    });
    const pullLockTx: AccountTx = {
      type: 'cross_pull_lock',
      data: {
        pullId: route.sourcePull!.pullId,
        tokenId: route.sourcePull!.tokenId,
        amount: route.sourcePull!.signedAmount,
        deadline: route.sourcePull!.deadline,
        fullHash: route.sourcePull!.fullHash,
        partialRoot: route.sourcePull!.partialRoot,
        crossJurisdiction: buildCrossJurisdictionPullBinding(route, 'source'),
        crossJurisdictionRoute: route,
      },
    };
    const baseCtx = createAccountConsensusContext(env, undefined, leftState);
    const ctx = { ...baseCtx, verifyHanko: async () => ({ valid: true, entityId: RIGHT }) };
    const draftOverlay = beginAccountTransition(forkAccountReplicaShell(leftAccount));
    const draftView = accountTransitionView(draftOverlay);
    const jClaimSession = createAccountJClaimSession({ get: () => undefined });
    const applyRes = await applyAccountTx(draftView, pullLockTx, false, 1_010, 0, true, ctx, jClaimSession);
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
    const res = await applyAccountInput(ctx, forkAccountReplicaShell(leftAccount), inbound, security);
    expect(res.ok).toBe(false);
    expect(accountInputPeerRejectionCode(res)).toBe('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED');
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
        quantizedGive: 100n * ONE_USDC,
        quantizedWant: 100n * ONE_USDC,
      },
    ]]);
    leftAccount.currentFrame.accountStateRoot = computeAccountStateRoot(leftAccount.state);
    leftAccount.currentFrame.stateHash = computeFrameHash(leftAccount.currentFrame);

    const leftState = makeEntityState(LEFT, forkAccountReplicaShell(leftAccount), {
      policy: { usdCreditLimitMinor: 50n * USD_CREDIT_MINOR_SCALE },
    });
    const frameTxs: AccountTx[] = [
      {
        type: 'swap_resolve',
        data: {
          offerId,
          fillRatio: 65_535,
          executionGiveAmount: 100n * ONE_USDC,
          executionWantAmount: 100n * ONE_USDC,
        },
      },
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
    const baseCtx = createAccountConsensusContext(env, undefined, leftState);
    const ctx = {
      ...baseCtx,
      verifyHanko: async () => ({ valid: true, entityId: RIGHT }),
    };
    const draftOverlay = beginAccountTransition(forkAccountReplicaShell(leftAccount));
    const draftView = accountTransitionView(draftOverlay);
    const jClaimSession = createAccountJClaimSession({ get: () => undefined });
    for (const tx of frameTxs) {
      const applyRes = await applyAccountTx(draftView, tx, false, 1_010, 0, true, ctx, jClaimSession);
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

  test('RC10: worker snapshot round-trips case-sensitive order IDs maker:A and maker:a', () => {
    const account = makeAccount(LEFT, [makeDelta(2, { rightCreditLimit: 10n * ONE_WETH })]);
    const state = makeEntityState(LEFT, account, {
      timestamp: 5_000,
      policy: { usdCreditLimitMinor: 50_000n * USD_CREDIT_MINOR_SCALE },
      wethAskLevels: [
        { ownerId: THIRD, orderId: 'maker:A', priceUsd: 2_500n, qtyWeth: ONE_WETH, placedAt: 4_500 },
        { ownerId: THIRD, orderId: 'maker:a', priceUsd: 2_600n, qtyWeth: ONE_WETH, placedAt: 4_500 },
      ],
    });
    const wire = structuredClone(buildWorkerCreditorPolicySnapshot(state));
    const decoded = decodeWorkerCreditorPolicySnapshot(wire, 'TEST_CASE_SENSITIVE');
    const orderIds = decoded?.quoteBooks?.['1/2']?.asks.map(order => order.orderId);
    expect(orderIds).toEqual(['maker:A', 'maker:a']);
  });

  test('RC10: prepareLocallyAuthoredEntityTxs splits observedQuotes into a separate trailing command nonce', () => {
    const clientWallet = HDNodeWallet.createRandom();
    const signerId = clientWallet.address.toLowerCase();
    const clientId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const clientAccount = makeAccount(clientId, [makeDelta(1, { rightCreditLimit: 50_000n * ONE_USDC })]);
    const clientState = makeEntityState(clientId, clientAccount, {
      timestamp: 10_000,
      withoutOrderbook: true,
      isHub: false,
      validator: signerId,
    });
    const env = createEmptyEnv('rc10-split-quotes');
    env.runtimeSeed = 'test-seed';
    registerSignerKey(env, signerId, Buffer.from(clientWallet.privateKey.slice(2), 'hex'));
    const futureQuoteBook: ObservedMarketQuoteBookRecord = {
      pairId: '1/2',
      baseTokenDecimals: 18,
      quoteTokenDecimals: 6,
      bids: [],
      asks: [{
        orderId: 'mm:future',
        ownerId: THIRD,
        priceTicks: (2_500n * ORDERBOOK_PRICE_SCALE).toString(),
        qtyLots: '1000000',
        placedAt: clientState.timestamp + 1,
      }],
    };
    const prepared = prepareLocallyAuthoredEntityTxs(env, clientState, signerId, [
      {
        type: 'openAccount',
        data: {
          targetEntityId: RIGHT,
          creditAmount: 50_000n * ONE_USDC,
          tokenId: 1,
          disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
        },
      },
      {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
          maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
        },
      },
      {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: DEFAULT_HUB_USD_CREDIT_LIMIT_MINOR,
          maxRebalanceFeeBps: DEFAULT_MAX_REBALANCE_FEE_BPS,
          observedQuotes: { '1/2': futureQuoteBook },
        },
      },
    ]);
    expect(prepared).toHaveLength(2);
    const cmd0 = prepared[0]!;
    const cmd1 = prepared[1]!;
    if (cmd0.type !== 'entityCommand' || cmd1.type !== 'entityCommand') {
      throw new Error('EXPECTED_ENTITY_COMMANDS');
    }
    expect(cmd1.data.nonce).toBe(cmd0.data.nonce + 1n);
    const inner0 = cmd0.data.txs[0]?.type === 'propose' && cmd0.data.txs[0].data.action.type === 'entity_transaction'
      ? cmd0.data.txs[0].data.action.data.txs
      : cmd0.data.txs;
    const inner1 = cmd1.data.txs[0]?.type === 'propose' && cmd1.data.txs[0].data.action.type === 'entity_transaction'
      ? cmd1.data.txs[0].data.action.data.txs
      : cmd1.data.txs;
    expect(inner0.map(tx => tx.type)).toEqual(['openAccount', 'setAccountCreditPolicy']);
    expect(inner0.some(tx => tx.type === 'setAccountCreditPolicy' && tx.data.observedQuotes !== undefined)).toBe(false);
    expect(inner1.map(tx => tx.type)).toEqual(['setAccountCreditPolicy']);
    expect(inner1[0]?.type === 'setAccountCreditPolicy' && inner1[0].data.observedQuotes?.['1/2']?.asks[0]?.orderId).toBe('mm:future');
  });

  test('RC11: prepareLocallyAuthoredEntityTxs preserves authored order when quote-bearing policy precedes revocation', () => {
    const clientWallet = HDNodeWallet.createRandom();
    const signerId = clientWallet.address.toLowerCase();
    const clientId = generateLazyEntityId([signerId], 1n).toLowerCase();
    const clientAccount = makeAccount(clientId, [makeDelta(1, { rightCreditLimit: 50_000n * ONE_USDC })]);
    const clientState = makeEntityState(clientId, clientAccount, {
      timestamp: 10_000,
      withoutOrderbook: true,
      isHub: false,
      validator: signerId,
    });
    const env = createEmptyEnv('rc11-preserve-order');
    env.runtimeSeed = 'test-seed';
    registerSignerKey(env, signerId, Buffer.from(clientWallet.privateKey.slice(2), 'hex'));
    const quoteBook: ObservedMarketQuoteBookRecord = {
      pairId: '1/2',
      baseTokenDecimals: 18,
      quoteTokenDecimals: 6,
      bids: [],
      asks: [{
        orderId: 'mm:order',
        ownerId: THIRD,
        priceTicks: (2_500n * ORDERBOOK_PRICE_SCALE).toString(),
        qtyLots: '1000000',
        placedAt: clientState.timestamp - 100,
      }],
    };
    const prepared = prepareLocallyAuthoredEntityTxs(env, clientState, signerId, [
      {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 100_000n * USD_CREDIT_MINOR_SCALE,
          observedQuotes: { '1/2': quoteBook },
        },
      },
      {
        type: 'setAccountCreditPolicy',
        data: {
          counterpartyEntityId: RIGHT,
          usdCreditLimitMinor: 0n,
        },
      },
    ]);
    expect(prepared).toHaveLength(2);
    const cmd0 = prepared[0]!;
    const cmd1 = prepared[1]!;
    if (cmd0.type !== 'entityCommand' || cmd1.type !== 'entityCommand') {
      throw new Error('EXPECTED_ENTITY_COMMANDS');
    }
    expect(cmd1.data.nonce).toBe(cmd0.data.nonce + 1n);
    const unwrap = (cmd: typeof cmd0) =>
      cmd.data.txs[0]?.type === 'propose' && cmd.data.txs[0].data.action.type === 'entity_transaction'
        ? cmd.data.txs[0].data.action.data.txs
        : cmd.data.txs;
    const inner0 = unwrap(cmd0);
    const inner1 = unwrap(cmd1);
    expect(inner0).toHaveLength(1);
    expect(inner1).toHaveLength(1);
    expect(inner0[0]?.type === 'setAccountCreditPolicy' && inner0[0].data.usdCreditLimitMinor).toBe(100_000n * USD_CREDIT_MINOR_SCALE);
    expect(inner0[0]?.type === 'setAccountCreditPolicy' && inner0[0].data.observedQuotes?.['1/2']?.asks[0]?.orderId).toBe('mm:order');
    expect(inner1[0]?.type === 'setAccountCreditPolicy' && inner1[0].data.usdCreditLimitMinor).toBe(0n);
    expect(inner1[0]?.type === 'setAccountCreditPolicy' && inner1[0].data.observedQuotes).toBeUndefined();
  });

  test('RC11: formatCreditorPolicyFingerprint includes canonical observedQuotes keccak256 digest', () => {
    const owner = `0x${'cc'.repeat(32)}`;
    const makeRecord = (asks: ObservedMarketQuoteBookRecord['asks']) =>
      normalizeAccountCreditPolicyRecord(
        { usdCreditLimitMinor: 50_000_000_000n },
        1_000,
        {
          '1/2': {
            pairId: '1/2',
            baseTokenDecimals: 18,
            quoteTokenDecimals: 6,
            bids: [],
            asks,
          },
        },
      );
    const noQuotes = normalizeAccountCreditPolicyRecord({ usdCreditLimitMinor: 50_000_000_000n }, 1_000);
    expect(formatCreditorPolicyFingerprint(noQuotes)).toBe('v1|usd=50000000000|age=|fee=|ts=1000|caps=');

    const fpA = formatCreditorPolicyFingerprint(makeRecord([
      { orderId: 'ask-2', ownerId: owner, priceTicks: '2000000000', qtyLots: '5000000', placedAt: 900 },
      { orderId: 'ask-1', ownerId: owner, priceTicks: '1000000000', qtyLots: '5000000', placedAt: 900 },
    ]));
    const fpB = formatCreditorPolicyFingerprint(makeRecord([
      { orderId: 'ask-1', ownerId: owner, priceTicks: '1000000000', qtyLots: '5000000', placedAt: 900 },
      { orderId: 'ask-2', ownerId: owner, priceTicks: '2000000000', qtyLots: '5000000', placedAt: 900 },
    ]));
    const fpC = formatCreditorPolicyFingerprint(makeRecord([
      { orderId: 'ask-1', ownerId: owner, priceTicks: '1000000000', qtyLots: '5000000', placedAt: 900 },
      { orderId: 'ask-2', ownerId: owner, priceTicks: '2500000000', qtyLots: '5000000', placedAt: 900 },
    ]));
    expect(fpA).toMatch(/^v1\|usd=50000000000\|age=\|fee=\|ts=1000\|caps=\|quotes=0x[0-9a-f]{64}$/);
    expect(fpA).toBe(fpB);
    expect(fpA).not.toBe(fpC);

    const revision = (orderId: string, ownerId: string) => formatCreditorPolicyFingerprint(makeRecord([
      { orderId, ownerId, priceTicks: '1000000000', qtyLots: '5000000', placedAt: 900 },
    ]));
    expect(revision('desk,west', owner)).not.toBe(revision('desk', `west,${owner}`));
    expect(revision('desk,west', owner)).not.toBe(revision('desk%2Cwest', owner));
  });
});
