import { expect, test } from 'bun:test';
import {
  addReplica,
  entity,
  makeAccount,
  makeState,
  makeJurisdiction,
  openWritableEntityAccounts,
  putTestAccountDelta,
  registerTestSigner,
  addr,
} from '../../helpers/cross-j';
import { applyEntityFrameWithMaterializedTestInfraContext } from '../../helpers/entity-frame';
import { installProofStack } from '../../helpers/consensus/settlement-transition';
import { generateLazyEntityId } from '../../../entity/factory';
import { handleSettleApprove } from '../../../entity/tx/handlers/payments/settle';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { hasQueuedWork } from '../../../account/consensus/held-forward';
import { hasPendingSettlementTransition } from '../../../account/tx/handlers/settlement/transition';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';
import { hasAccountWorkNow } from '../../../entity/consensus/account/work-index';
import { runAccountAuthorityEntityStage } from '../../../entity/consensus/account/execution-stage';
import { collectLendingWithdrawals } from '../../../books/lend/withdrawals';
import { demandSavingsRenewals } from '../../../books/lend/renewals';
import { ensureLendingState } from '../../../books/lend/state';
import { lendingTermsKey } from '../../../books/lend/policy';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { LIMITS } from '../../../config/constants';
import { createEmptyEnv } from '../../../runtime';
import { processOrderbookSwaps } from '../../../entity/tx/handlers/account/orderbook';
import { createOrderbookExtState, getStaticSwapTokenDimensions } from '../../../books/swap/types';
import { markWorkingOrderbookOffer, normalizeSwapOfferForOrderbook } from '../../../books/swap/swap-execution';
import { catalogTokenRegistry } from '../../helpers/j-replica';
import type { AccountTx } from '../../../types/account';

const HUB = entity('22');
const USER = entity('11');
const SIGNER = addr('33');
const JURISDICTION = makeJurisdiction('Testnet', 31_337, '41', '42');
const POSITION = 'lend-1111111111111111';

const settleTx: AccountTx = {
  type: 'settle_transition',
  data: { kind: 'upsert', revision: 1, ops: [{ type: 'c2r', tokenId: 1, amount: 1n }], executorIsLeft: true },
};

const creditTx: AccountTx = {
  type: 'credit_limit',
  data: { tokenId: 1, amount: 500n, side: 'left' },
};

test('hasQueuedWork, hasPendingSettlementTransition, accountHasProposableMempool, and hasAccountWorkNow see stagedTxs', () => {
  const state = makeState(HUB, SIGNER, JURISDICTION, USER);
  const account = state.accounts.get(USER)!;
  expect(account.mempool).toHaveLength(0);
  expect(hasQueuedWork(account)).toBe(false);
  expect(hasQueuedWork(account, [creditTx])).toBe(true);
  expect(hasPendingSettlementTransition(account)).toBe(false);
  expect(hasPendingSettlementTransition(account, [settleTx])).toBe(true);
  expect(accountHasProposableMempool(account)).toBe(false);
  expect(accountHasProposableMempool(account, undefined, [creditTx])).toBe(true);

  const env = createEmptyEnv('worker-det-work');
  expect(hasAccountWorkNow(env, state, account, state.timestamp)).toBe(false);
  expect(hasAccountWorkNow(env, state, account, state.timestamp, [creditTx])).toBe(true);
});

test('collectLendingWithdrawals and demandSavingsRenewals skip Accounts that already have stagedTxs', async () => {
  const account = makeAccount(USER, HUB);
  putTestAccountDelta(account, { ...account.state.deltas.get(1)!, collateral: 20_000n, ondelta: 10_000n });
  const funded = await applyAccountTxToMutableReplica(
    account,
    {
      type: 'lending_fund',
      data: {
        positionId: POSITION,
        lenderEntityId: USER,
        hubEntityId: HUB,
        tokenId: 1,
        amount: 10_000n,
        termId: 'demand',
        interestBps: 500,
      },
    },
    true,
    1_000,
  );
  expect(funded.ok).toBe(true);

  const state = makeState(HUB, SIGNER, JURISDICTION, USER);
  const accounts = openWritableEntityAccounts(state);
  accounts.set(USER, account);
  const lending = ensureLendingState(state);
  lending.terms ??= new Map();
  lending.terms.set(
    lendingTermsKey({ ...account.state.domain, tokenId: 1, termId: 'demand' }),
    {
      ...account.state.domain,
      tokenId: 1,
      termId: 'demand',
      savingsInterestBps: 600,
      borrowInterestBps: 800,
      maxLoanAmount: 50_000n,
      expiresAt: 10_000_000_000,
      updatedAt: 1_000,
    },
  );
  lending.savings.set(POSITION, {
    positionId: POSITION,
    hubEntityId: HUB,
    lenderEntityId: USER,
    tokenId: 1,
    principalAmount: 10_000n,
    termId: 'demand',
    interestBps: 500,
    openedAt: 1_000,
    status: 'queued',
    closeOrder: 1,
  });

  // Without stagedTxs, withdrawal fires. With stagedTxs on USER, Account is busy so skip it!
  expect(collectLendingWithdrawals(state)).toHaveLength(1);
  expect(collectLendingWithdrawals(state, id => (id === USER ? [creditTx] : []))).toHaveLength(0);

  // Switch position to 'open' to verify demandSavingsRenewals also skips busy staged Account.
  lending.savings.get(POSITION)!.status = 'open';
  expect(demandSavingsRenewals(state)).toHaveLength(1);
  expect(demandSavingsRenewals(state, id => (id === USER ? [creditTx] : []))).toHaveLength(0);
});

test('AccountAuthorityEntityStage deduplicates lifecycle txs and enforces ACCOUNT_MEMPOOL_SIZE on enqueue', async () => {
  const env = createEmptyEnv('worker-det-stage');
  const state = makeState(HUB, SIGNER, JURISDICTION, USER);
  const account = state.accounts.get(USER)!;
  const provider = {
    mode: 'ts-worker' as const,
    async executeAccountInboundBatch() {
      return [];
    },
    async executeAccountOutboundBatch() {
      return { proposals: [], generatedAdmissions: [] };
    },
    async discardEntityFrameAttempt() {},
  };
  await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: HUB,
      ownerSignerId: SIGNER,
      provider: provider as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
    } as never,
    async () => {
      const stage = env.accountAuthorityEntityStage!;
      await stage.beginEntityAccountFrame({
        ownerEntityId: HUB,
        entityState: state,
        entityContext: { timestamp: state.timestamp, finalizedJHeight: 0 },
        entityHeight: state.height,
        entityTxs: [],
        accounts: state.accounts,
        accountForWrite: (id: string) => state.accounts.get(id),
      } as never);
      // Duplicate lifecycle tx in same batch + repeat in second batch must admit only once.
      const first = await stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: [settleTx, settleTx] },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(first?.ok).toBe(true);
      if (first?.ok) expect(first.admittedAccountTxCount).toBe(1);
      const second = await stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: [settleTx] },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(second?.ok).toBe(true);
      if (second?.ok) expect(second.admittedAccountTxCount).toBe(0);
      expect(stage.stagedAccountTxs(USER)).toHaveLength(1);

      // Enqueue past ACCOUNT_MEMPOOL_SIZE must throw ACCOUNT_MEMPOOL_LIMIT_EXCEEDED.
      const filler: AccountTx[] = Array.from({ length: LIMITS.ACCOUNT_MEMPOOL_SIZE }, (_, i) => ({
        type: 'direct_payment',
        data: { toEntityId: USER, tokenId: 1, amount: BigInt(i + 1) },
      }));
      await expect(stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: filler },
        timestamp: state.timestamp,
        jHeight: 0,
      })).rejects.toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
    },
  );
});

test('checkpoint and rollbackTo restore full stagedTxs across replaceDisputeLifecycle', async () => {
  const env = createEmptyEnv('worker-det-cp');
  const state = makeState(HUB, SIGNER, JURISDICTION, USER);
  const account = state.accounts.get(USER)!;
  const provider = {
    mode: 'ts-worker' as const,
    async executeAccountInboundBatch() {
      return [];
    },
    async executeAccountOutboundBatch() {
      return { proposals: [], generatedAdmissions: [] };
    },
    async discardEntityFrameAttempt() {},
  };
  await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: HUB,
      ownerSignerId: SIGNER,
      provider: provider as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
    } as never,
    async () => {
      const stage = env.accountAuthorityEntityStage!;
      await stage.beginEntityAccountFrame({
        ownerEntityId: HUB,
        entityState: state,
        entityContext: { timestamp: state.timestamp, finalizedJHeight: 0 },
        entityHeight: state.height,
        entityTxs: [],
        accounts: state.accounts,
        accountForWrite: (id: string) => state.accounts.get(id),
      } as never);
      const first = await stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: [creditTx] },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(first?.ok).toBe(true);
      expect(stage.stagedAccountTxs(USER)).toEqual([creditTx]);

      const cp = stage.checkpoint();
      stage.recordAccountEnvelopeUpdate(USER, { type: 'replaceDisputeLifecycle', status: 'dispute_preparing' });
      expect(stage.stagedAccountTxs(USER)).toEqual([]);

      stage.rollbackTo(cp);
      expect(stage.stagedAccountTxs(USER)).toEqual([creditTx]);
    },
  );
});

test('processOrderbookSwaps skips duplicate swap_resolve when stagedAccountTxs already stages one', () => {
  const state = makeState(HUB, SIGNER, JURISDICTION, USER);
  state.orderbookExt = createOrderbookExtState({
    entityId: HUB,
    name: 'Hub',
    minTradeSize: 0n,
    referenceTokenId: 1,
    usdQuoteAuthorityEntityId: HUB,
    spreadDistribution: { makerBps: 0, takerBps: 10000, hubBps: 0, makerReferrerBps: 0, takerReferrerBps: 0 },
  });
  const unknownOffer = markWorkingOrderbookOffer(
    normalizeSwapOfferForOrderbook(
      {
        offerId: 'staged-cancel-offer',
        fromEntity: HUB,
        toEntity: USER,
        makerIsLeft: false,
        createdHeight: 1,
        giveTokenId: 9999,
        wantTokenId: 1,
        ...getStaticSwapTokenDimensions(2, 1),
        giveTokenDecimals: 18,
        giveAmount: 10n ** 18n,
        wantAmount: 2500_000000n,
        priceTicks: 25000000n,
        maxFee: 0n,
        minNetReceive: 2500_000000n,
        timeInForce: 0,
      },
      USER,
    ),
  );
  // Without stagedAccountTxs, the invalid offer queues one swap_resolve cancellation.
  const withoutStaged = processOrderbookSwaps(state, [unknownOffer], { tokenRegistry: catalogTokenRegistry });
  expect(withoutStaged.accountTxs).toHaveLength(1);
  expect(withoutStaged.accountTxs[0]?.tx.type).toBe('swap_resolve');

  // With a staged swap_resolve for the same offerId, no duplicate swap_resolve may be emitted.
  const stagedResolve = withoutStaged.accountTxs[0]!.tx;
  const withStaged = processOrderbookSwaps(state, [unknownOffer], {
    tokenRegistry: catalogTokenRegistry,
    stagedAccountTxs: id => (id === USER ? [stagedResolve] : []),
  });
  expect(withStaged.accountTxs).toHaveLength(0);
});

test('materializeDeferredSettlementApprovals waits for staged ProofBody-mutating swap_resolve in worker mode', async () => {
  const env = createEmptyEnv('worker-det-deferred-swap-resolve');
  const signer = registerTestSigner(env, 'worker-det-deferred-swap-resolve', '1');
  const self = generateLazyEntityId([signer], 1n).toLowerCase();
  const state = makeState(self, signer, JURISDICTION, USER);
  addReplica(env, state, signer);
  installProofStack(env, state);
  const account = makeAccount(self, USER, JURISDICTION);
  const upserted = await applyAccountTxToMutableReplica(
    account,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  );
  expect(upserted.ok).toBe(true);
  openWritableEntityAccounts(state).set(USER, account);
  const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
  state.deferredAccountProposals = PersistentEntityCollectionMap.from(new Map([[USER, workspaceHash]]));

  const stagedSwapResolve: AccountTx = {
    type: 'swap_resolve',
    data: {
      offerId: 'staged-cancel-offer',
      giveTokenId: 2,
      wantTokenId: 1,
      expectedRestingGiveAmount: 10n ** 18n,
      giveAmount: 0n,
      wantAmount: 0n,
      feeAmount: 0n,
      cancelRemainder: true,
      comment: 'cancel_request',
    },
  };
  const makeProvider = () => ({
    mode: 'ts-worker' as const,
    async executeAccountInboundBatch() {
      return [];
    },
    async executeEntityBooksBatch() {},
    async executeAccountOutboundBatch() {
      return { proposals: [], generatedAdmissions: [] };
    },
    async discardEntityFrameAttempt() {},
  });

  // With a staged swap_resolve (ProofBody-mutating), deferred approval must stay waiting:
  // signing Hanko over the pre-swap_resolve ProofBody halts Stage-3 workers on mismatch.
  const deferredWithResolve = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider() as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
    } as never,
    async () => {
      const stage = env.accountAuthorityEntityStage!;
      await stage.beginEntityAccountFrame({
        ownerEntityId: self,
        entityState: state,
        entityContext: { timestamp: state.timestamp, finalizedJHeight: 0 },
        entityHeight: state.height,
        entityTxs: [],
        accounts: state.accounts,
        accountForWrite: (id: string) => state.accounts.get(id),
      } as never);
      const enq = await stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: [stagedSwapResolve] },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(enq?.ok).toBe(true);
      return applyEntityFrameWithMaterializedTestInfraContext(env, state, [], 2_000);
    },
  );
  expect(deferredWithResolve.newState.deferredAccountProposals?.get(USER)).toBe(workspaceHash);
  expect(deferredWithResolve.newState.accounts.get(USER)?.mempool ?? []).toHaveLength(0);

  // Sanity: a request-only staged tx (set_credit_limit) does not alter ProofBody and must not block approval.
  const approved = await handleSettleApprove(
    state,
    { type: 'settle_approve', data: { counterpartyEntityId: USER, workspaceHash } },
    env,
  );
  expect(approved.newState.deferredAccountProposals?.get(USER)).toBe(workspaceHash);
  const proceededWithMetadata = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider() as never,
      occurrence: { kind: 'runtime-input', inputIndex: 1 },
    } as never,
    async () => {
      const stage = env.accountAuthorityEntityStage!;
      await stage.beginEntityAccountFrame({
        ownerEntityId: self,
        entityState: approved.newState,
        entityContext: { timestamp: approved.newState.timestamp, finalizedJHeight: 0 },
        entityHeight: approved.newState.height,
        entityTxs: [],
        accounts: approved.newState.accounts,
        accountForWrite: (id: string) => approved.newState.accounts.get(id),
      } as never);
      await stage.executeAccountInput({
        account: approved.newState.accounts.get(USER)!,
        input: { kind: 'enqueue', txs: [creditTx] },
        timestamp: approved.newState.timestamp,
        jHeight: 0,
      });
      return applyEntityFrameWithMaterializedTestInfraContext(env, approved.newState, [], 2_001);
    },
  );
  expect(proceededWithMetadata.newState.deferredAccountProposals?.has(USER)).toBe(false);
});
