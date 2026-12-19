import { provisionEntityEncryptionKey } from '../../../entity/auth/crypto';
import { describe, expect, test } from 'bun:test';

import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import { applyAccountInput } from '../../../account/consensus';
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
  normalizeAccountCreditPolicyRecord,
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
  applyCommand,
  createBook,
  createOrderbookExtState,
  DEFAULT_SPREAD_DISTRIBUTION,
  getSwapLotScaleForDecimals,
  ORDERBOOK_PRICE_SCALE,
} from '../../../books/swap';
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

  test('rejects inbound ACK without disputing when peer frame breaches local USD ceiling', async () => {
    const env = createEmptyEnv('credit-policy-inbound');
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
    expect(result.ok).toBe(false);
    expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED');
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

  test('persists policy, per-order timestamps, and observed quote books across storage without altering Entity state root', () => {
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
      .toBe(computeCanonicalEntityConsensusStateHashCold(baseState));

    const core = validateStorageEntityCoreDocValue(projectEntityCoreDoc(updated));
    const hydrated = hydrateEntityStateFromStorage({
      core,
      accounts: new Map([[RIGHT, account]]),
      books: new Map(),
    });
    expect(hydrated.accountCreditPolicies?.[RIGHT]).toEqual({
      usdCreditLimitMinor: (250n * USD_CREDIT_MINOR_SCALE).toString(),
      tokenHardLimits: { '1': (100n * ONE_USDC).toString(), '2': '0' },
      maxQuoteAgeMs: 5_000,
      maxRebalanceFeeBps: 25,
      updatedAt: 2_000,
    });
    expect(hydrated.orderQuotePlacedAt).toEqual({ '1/2': { 'order-1': 1_900 } });
    expect(hydrated.observedQuoteBooks).toEqual(observed);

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
      expect(overCapRes.ok).toBe(false);
      expect(accountInputPeerRejectionCode(overCapRes)).toBe('ACCOUNT_INPUT_LOCAL_CREDIT_POLICY_REJECTED');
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
});
