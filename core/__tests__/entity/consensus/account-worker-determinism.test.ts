import { createEntityFrameCandidateState } from '../../../entity/state-clone';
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
import { attachSettlementHankoWitness, installProofStack } from '../../helpers/consensus/settlement-transition';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { buildSettlementHankoDraft, handleSettleApprove } from '../../../entity/tx/handlers/payments/settle';
import { generateLazyEntityId } from '../../../entity/factory';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { freezeDisputedAccount } from '../../../account/consensus/dispute/policy';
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
  type: 'set_credit_limit',
  data: { tokenId: 1, amount: 500n },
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
      // The end of an open payment is staged into a full Account too, as the inline engine queues it.
      const enqueue = (txs: AccountTx[]) =>
        stage.executeAccountInput({ account, input: { kind: 'enqueue', txs }, timestamp: state.timestamp, jHeight: 0 });
      await enqueue(filler.slice(1));
      const end: AccountTx = { type: 'htlc_resolve', data: { lockId: `0x${'71'.repeat(32)}`, outcome: 'error', reason: 'timeout' } };
      expect((await enqueue([end]))?.ok).toBe(true);
      expect(stage.stagedAccountTxs(USER).at(-1)).toEqual(end);
      await expect(enqueue(filler.slice(0, 1))).rejects.toThrow('ACCOUNT_MEMPOOL_LIMIT_EXCEEDED');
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

      // The staged view loses what the freeze of the Account drops: a start keeps evidence, finality keeps none.
      const fill = { type: 'swap_resolve', data: { offerId: 'offer-1', fillNumerator: 1n, fillDenominator: 1n, cancelRemainder: true } } as AccountTx;
      const second = await stage.executeAccountInput({
        account, input: { kind: 'enqueue', txs: [fill] }, timestamp: state.timestamp, jHeight: 0,
      });
      expect(second?.ok).toBe(true);
      expect(stage.stagedAccountTxs(USER)).toEqual([creditTx, fill]);
      const inline = { ...makeAccount(HUB, USER, JURISDICTION), mempool: [creditTx, fill] };
      const beforeStart = stage.checkpoint();
      for (const [type, retainsEvidence] of [['applyDisputeStarted', true], ['applyDisputeFinality', false]] as const) {
        const frozen = { ...inline };
        freezeDisputedAccount(frozen, retainsEvidence);
        stage.recordAccountEnvelopeUpdate(USER, { type, finality: {} } as never);
        expect(stage.stagedAccountTxs(USER)).toEqual(frozen.mempool);
        expect(frozen.mempool).toEqual(retainsEvidence ? [fill] : []);
        stage.rollbackTo(beforeStart);
      }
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
  const makeProvider = (
    txsToStageInBooks: AccountTx[],
    capturedAdmissions?: AccountTx[],
  ) => ({
    mode: 'ts-worker' as const,
    async executeAccountInboundBatch() {
      return [];
    },
    async executeEntityBooksBatch() {
      const stage = env.accountAuthorityEntityStage!;
      const enq = await stage.executeAccountInput({
        account,
        input: { kind: 'enqueue', txs: txsToStageInBooks },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(enq?.ok).toBe(true);
    },
    async executeAccountOutboundBatch(req: { admissions: Array<{ input: { kind: string; txs?: AccountTx[] } }> }) {
      if (capturedAdmissions) {
        for (const a of req.admissions) {
          if (a.input.kind === 'enqueue' && a.input.txs) capturedAdmissions.push(...a.input.txs);
        }
      }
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
      provider: makeProvider([stagedSwapResolve]) as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
    } as never,
    () => applyEntityFrameWithMaterializedTestInfraContext(env, state, [], 2_000),
  );
  expect(deferredWithResolve.newState.deferredAccountProposals?.get(USER)).toBe(workspaceHash);
  expect(deferredWithResolve.newState.accounts.get(USER)?.mempool ?? []).toHaveLength(0);

  // Sanity: a request-only staged tx (set_credit_limit on EXISTING token 1) does not alter
  // ProofBody and must not block approval.
  const approved = await handleSettleApprove(createEntityFrameCandidateState(state), { type: 'settle_approve', data: { counterpartyEntityId: USER, workspaceHash } }, env);
  expect(approved.newState.deferredAccountProposals?.get(USER)).toBe(workspaceHash);
  const existingAdmissions: AccountTx[] = [];
  const proceededWithMetadata = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider([creditTx], existingAdmissions) as never,
      occurrence: { kind: 'runtime-input', inputIndex: 1 },
    } as never,
    () => applyEntityFrameWithMaterializedTestInfraContext(env, approved.newState, [], 2_001),
  );
  expect(proceededWithMetadata.newState.deferredAccountProposals?.has(USER)).toBe(false);
  const existingTokenHanko = existingAdmissions.find(tx => tx.type === 'settle_transition');
  expect(existingTokenHanko?.type).toBe('settle_transition');
  const existingHashes = proceededWithMetadata.collectedHashes.filter(h => h.type === 'settlement' || h.type === 'dispute');
  const existingTokenState = proceededWithMetadata.newState;
  const existingTokenWitnessed = await attachSettlementHankoWitness(
    env,
    existingTokenState,
    USER,
    existingTokenHanko as Extract<AccountTx, { type: 'settle_transition' }>,
    existingHashes,
    2,
  );
  const existingReplay = makeAccount(self, USER, JURISDICTION);
  expect((await applyAccountTxToMutableReplica(
    existingReplay,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  const consensusContext = createAccountConsensusContext(env);
  expect((await applyAccountTxToMutableReplica(existingReplay, creditTx, self < USER, 2_001, 0, { consensusContext })).ok).toBe(true);
  expect((await applyAccountTxToMutableReplica(existingReplay, existingTokenWitnessed, self < USER, 2_002, 0, { consensusContext })).ok).toBe(true);
});

test('materializeDeferredSettlementApprovals defers new-token set_credit_limit, allows standalone swap_cancel_request, and fails closed on unknown tx', async () => {
  const env = createEmptyEnv('worker-det-deferred-credit-proofbody');
  const signer = registerTestSigner(env, 'worker-det-deferred-credit-proofbody', '1');
  const self = generateLazyEntityId([signer], 1n).toLowerCase();
  const state = makeState(self, signer, JURISDICTION, USER);
  addReplica(env, state, signer);
  installProofStack(env, state);
  const consensusContext = createAccountConsensusContext(env);
  const account = makeAccount(self, USER, JURISDICTION);
  expect((await applyAccountTxToMutableReplica(
    account,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  expect(account.state.deltas.has(99)).toBe(false);
  openWritableEntityAccounts(state).set(USER, account);
  const workspaceHash = account.state.settlementWorkspace!.workspaceHash;
  state.deferredAccountProposals = PersistentEntityCollectionMap.from(new Map([[USER, workspaceHash]]));

  const newTokenCreditTx: AccountTx = {
    type: 'set_credit_limit',
    data: { tokenId: 99, amount: 500n },
  };
  const makeProvider = (
    targetAccount: typeof account,
    txsToStageInBooks: AccountTx[],
    capturedAdmissions?: AccountTx[],
  ) => ({
    mode: 'ts-worker' as const,
    async executeAccountInboundBatch() {
      return [];
    },
    async executeEntityBooksBatch() {
      const stage = env.accountAuthorityEntityStage!;
      const enq = await stage.executeAccountInput({
        account: targetAccount,
        input: { kind: 'enqueue', txs: txsToStageInBooks },
        timestamp: state.timestamp,
        jHeight: 0,
      });
      expect(enq?.ok).toBe(true);
    },
    async executeAccountOutboundBatch(req: { admissions: Array<{ input: { kind: string; txs?: AccountTx[] } }> }) {
      if (capturedAdmissions) {
        for (const a of req.admissions) {
          if (a.input.kind === 'enqueue' && a.input.txs) capturedAdmissions.push(...a.input.txs);
        }
      }
      return { proposals: [], generatedAdmissions: [] };
    },
    async discardEntityFrameAttempt() {},
  });

  // Counterexample proof: signing before set_credit_limit(99) and applying [set_credit_limit(99), hanko]
  // fails ProofBody hash verification (POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH).
  const staleDraft = buildSettlementHankoDraft(account, state, USER, env);
  const staleSigned = await attachSettlementHankoWitness(env, state, USER, staleDraft.tx, staleDraft.hashesToSign, 1);
  const counterexampleAccount = makeAccount(self, USER, JURISDICTION);
  expect((await applyAccountTxToMutableReplica(
    counterexampleAccount,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  expect((await applyAccountTxToMutableReplica(counterexampleAccount, newTokenCreditTx, self < USER, 2_000, 0, { consensusContext })).ok).toBe(true);
  const mismatch = await applyAccountTxToMutableReplica(counterexampleAccount, staleSigned, self < USER, 2_001, 0, { consensusContext });
  expect(mismatch.ok).toBe(false);
  expect(!mismatch.ok ? mismatch.rejection.message : '').toContain('POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH');
  // Restore clean account without the temporary mempool tx pushed by attachSettlementHankoWitness.
  state.accounts.get(USER)!.mempool.pop();

  // Frame 1 (worker mode): staged set_credit_limit for NEW token 99 must defer approval.
  const frame1Admissions: AccountTx[] = [];
  const deferredFrame1 = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider(account, [newTokenCreditTx], frame1Admissions) as never,
      occurrence: { kind: 'runtime-input', inputIndex: 0 },
    } as never,
    () => applyEntityFrameWithMaterializedTestInfraContext(env, state, [], 2_000),
  );
  expect(deferredFrame1.newState.deferredAccountProposals?.get(USER)).toBe(workspaceHash);
  expect(frame1Admissions.some(tx => tx.type === 'settle_transition')).toBe(false);

  // Frame 2: after set_credit_limit(99) commits onto account, approval materializes and verifies cleanly.
  const afterCreditState = deferredFrame1.newState;
  const committedAccount = openWritableEntityAccounts(afterCreditState).getForWrite(USER)!;
  expect((await applyAccountTxToMutableReplica(committedAccount, newTokenCreditTx, self < USER, 2_001, 0, { consensusContext })).ok).toBe(true);
  expect(committedAccount.state.deltas.has(99)).toBe(true);
  const frame2Admissions: AccountTx[] = [];
  const frame2 = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider(committedAccount, [], frame2Admissions) as never,
      occurrence: { kind: 'runtime-input', inputIndex: 1 },
    } as never,
    () => applyEntityFrameWithMaterializedTestInfraContext(env, afterCreditState, [], 2_002),
  );
  expect(frame2.newState.deferredAccountProposals?.has(USER)).toBe(false);
  const freshHanko = frame2Admissions.find(tx => tx.type === 'settle_transition') as Extract<AccountTx, { type: 'settle_transition' }>;
  expect(freshHanko?.type).toBe('settle_transition');
  const freshHashes = frame2.collectedHashes.filter(h => h.type === 'settlement' || h.type === 'dispute');
  const freshSigned = await attachSettlementHankoWitness(env, frame2.newState, USER, freshHanko, freshHashes, 2);
  const frame2Account = openWritableEntityAccounts(frame2.newState).getForWrite(USER)!;
  expect((await applyAccountTxToMutableReplica(frame2Account, freshSigned, self < USER, 2_003, 0, { consensusContext })).ok).toBe(true);

  // Control: standalone swap_cancel_request does not mutate ProofBody and must not block approval.
  const cancelState = makeState(self, signer, JURISDICTION, USER);
  addReplica(env, cancelState, signer);
  const cancelAccount = makeAccount(self, USER, JURISDICTION);
  cancelAccount.state.swapOffers = cancelAccount.state.swapOffers.updated('resting-offer-1', {
    offerId: 'resting-offer-1',
    fromEntity: self,
    toEntity: USER,
    makerIsLeft: self < USER,
    createdHeight: 1,
    giveTokenId: 1,
    wantTokenId: 1,
    giveAmount: 10n,
    wantAmount: 10n,
    priceTicks: 1n,
    maxFee: 0n,
    minNetReceive: 10n,
    timeInForce: 0,
  } as never);
  expect((await applyAccountTxToMutableReplica(
    cancelAccount,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  openWritableEntityAccounts(cancelState).set(USER, cancelAccount);
  const cancelWsHash = cancelAccount.state.settlementWorkspace!.workspaceHash;
  cancelState.deferredAccountProposals = PersistentEntityCollectionMap.from(new Map([[USER, cancelWsHash]]));
  const cancelTx: AccountTx = { type: 'swap_cancel_request', data: { offerId: 'resting-offer-1' } };
  const cancelAdmissions: AccountTx[] = [];
  const cancelFrame = await runAccountAuthorityEntityStage(
    env,
    {
      ownerEntityId: self,
      ownerSignerId: signer,
      provider: makeProvider(cancelAccount, [cancelTx], cancelAdmissions) as never,
      occurrence: { kind: 'runtime-input', inputIndex: 2 },
    } as never,
    () => applyEntityFrameWithMaterializedTestInfraContext(env, cancelState, [], 3_000),
  );
  expect(cancelFrame.newState.deferredAccountProposals?.has(USER)).toBe(false);
  const cancelHanko = cancelAdmissions.find(tx => tx.type === 'settle_transition') as Extract<AccountTx, { type: 'settle_transition' }>;
  expect(cancelHanko?.type).toBe('settle_transition');
  const cancelHashes = cancelFrame.collectedHashes.filter(h => h.type === 'settlement' || h.type === 'dispute');
  const cancelSigned = await attachSettlementHankoWitness(env, cancelFrame.newState, USER, cancelHanko, cancelHashes, 3);
  const cancelReplay = makeAccount(self, USER, JURISDICTION);
  cancelReplay.state.swapOffers = cancelAccount.state.swapOffers;
  expect((await applyAccountTxToMutableReplica(
    cancelReplay,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  expect((await applyAccountTxToMutableReplica(cancelReplay, cancelTx, self < USER, 3_001, 0, { consensusContext })).ok).toBe(true);
  expect((await applyAccountTxToMutableReplica(cancelReplay, cancelSigned, self < USER, 3_002, 0, { consensusContext })).ok).toBe(true);

  // Fail-closed guard: unknown AccountTx.type must throw instead of silently returning falsy.
  const badState = makeState(self, signer, JURISDICTION, USER);
  addReplica(env, badState, signer);
  const badAccount = makeAccount(self, USER, JURISDICTION);
  expect((await applyAccountTxToMutableReplica(
    badAccount,
    {
      type: 'settle_transition',
      data: { kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: true },
    },
    self < USER,
    1_000,
  )).ok).toBe(true);
  openWritableEntityAccounts(badState).set(USER, badAccount);
  badState.deferredAccountProposals = PersistentEntityCollectionMap.from(
    new Map([[USER, badAccount.state.settlementWorkspace!.workspaceHash]]),
  );
  const bogusTx = { type: 'credit_limit', data: { tokenId: 1, amount: 500n } } as unknown as AccountTx;
  await expect(
    runAccountAuthorityEntityStage(
      env,
      {
        ownerEntityId: self,
        ownerSignerId: signer,
        provider: makeProvider(badAccount, [bogusTx]) as never,
        occurrence: { kind: 'runtime-input', inputIndex: 3 },
      } as never,
      () => applyEntityFrameWithMaterializedTestInfraContext(env, badState, [], 4_000),
    ),
  ).rejects.toThrow('ACCOUNT_TX_TYPE_UNSUPPORTED:credit_limit');
});
