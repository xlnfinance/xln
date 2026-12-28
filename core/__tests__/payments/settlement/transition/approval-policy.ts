import { expect } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import {
  canAutoApproveWorkspace,
  buildSettlementHankoDraft,
  processCommittedSettlementTransitionFollowup,
} from '../../../../entity/tx/handlers/payments/settle';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../../runtime';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import { createDefaultDelta } from '../../../../account/state/delta';
import { LIMITS, TOKENS } from '../../../../config/constants';
import { getDefaultCreditLimit } from '../../../../account/utils';
import { projectSettlementDeltaOverrides } from '../../../../account/settlement/settlement-projection';
import {
  addReplica,
  addr,
  makeAccount,
  makeJurisdiction,
  makeState,
  registerTestSigner,
} from '../../../helpers/cross-j';
import {
  transition,
  writableAccount,
  installProofStack,
  TEST_CLAUSE_EVALUATOR,
} from '../../../helpers/consensus/settlement-transition';
import {
  LEFT,
  RIGHT,
  applyFinalizedAccountJEvents,
  putDelta,
  upsert,
  upsertOnState,
  applyOnEntity,
  accountSettledEvent,
} from './fixtures';

export function registerApprovalPolicy(test: typeof import('bun:test').test): void {
  test('safe counterparty auto-approval starts only after the upsert Account frame commits', async () => {
    const env = createEmptyEnv('settlement-transition-committed-auto-approve');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-committed-auto-approve', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-committed-auto-approve', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    const rightSecondSigner = addr('33');
    rightState.config.validators = [rightSigner, rightSecondSigner];
    rightState.config.shares = { [rightSigner]: 1n, [rightSecondSigner]: 1n };
    rightState.config.threshold = 2n;
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    });

    expect(rightState.accounts.get(LEFT)?.state.settlementWorkspace).toBeUndefined();
    const { result: applied, account: rightAccount } = await applyOnEntity(rightState, LEFT, tx, true);
    expect(applied.ok).toBe(true);
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();

    processCommittedSettlementTransitionFollowup(
      rightAccount,
      tx,
      {
        ...rightAccount.currentFrame,
        height: 1,
        timestamp: 1_000,
        accountTxs: [tx],
      },
      true,
      LEFT,
      rightState,
      env,
    );

    // Auto-approval records exact intent. Consensus materializes its nonce and
    // secondary hashes only after every earlier Account transition drains.
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();
    expect(rightState.deferredAccountProposals?.get(LEFT))
      .toBe(rightAccount.state.settlementWorkspace?.workspaceHash);

    // The peer replaces its workspace before our approval materializes. The
    // stale deferral yields to the newly committed workspace; it used to throw
    // SETTLEMENT_APPROVAL_ALREADY_DEFERRED after commit and halt the Runtime.
    const firstHash = rightAccount.state.settlementWorkspace!.workspaceHash;
    const replacement = transition({
      kind: 'upsert',
      revision: 2,
      previousWorkspaceHash: firstHash,
      ops: [{ type: 'r2r', tokenId: 1, amount: 3n }],
      executorIsLeft: true,
    });
    const { result: replaced, account: replacedAccount } =
      await applyOnEntity(rightState, LEFT, replacement, true);
    expect(replaced.ok).toBe(true);
    processCommittedSettlementTransitionFollowup(
      replacedAccount,
      replacement,
      { ...replacedAccount.currentFrame, height: 2, timestamp: 1_001, accountTxs: [replacement] },
      true,
      LEFT,
      rightState,
      env,
    );
    const secondHash = replacedAccount.state.settlementWorkspace!.workspaceHash;
    expect(secondHash).not.toBe(firstHash);
    expect(rightState.deferredAccountProposals?.get(LEFT)).toBe(secondHash);
  });

  test('pure debt forgiveness is never classified as safe for automatic approval', async () => {
    const pureForgiveness = makeAccount(LEFT, RIGHT);
    expect((await upsert(pureForgiveness, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    expect(canAutoApproveWorkspace(pureForgiveness.state.settlementWorkspace!, false, pureForgiveness)).toBe(false);
  });

  test('a committed rawDiff never auto-attaches a Hanko for its counterparty', async () => {
    const env = createEmptyEnv('settlement-transition-raw-diff-manual-only');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const leftSigner = registerTestSigner(env, 'settlement-transition-raw-diff-manual-only', '1');
    const rightSigner = registerTestSigner(env, 'settlement-transition-raw-diff-manual-only', '2');
    const leftState = makeState(LEFT, leftSigner, jurisdiction, RIGHT);
    const rightState = makeState(RIGHT, rightSigner, jurisdiction, LEFT);
    addReplica(env, leftState, leftSigner);
    addReplica(env, rightState, rightSigner);
    const tx = transition({
      kind: 'upsert',
      revision: 1,
      ops: [{
        type: 'rawDiff',
        tokenId: 1,
        leftDiff: 0n,
        rightDiff: 0n,
        collateralDiff: 0n,
        ondeltaDiff: 1n,
      }],
      executorIsLeft: true,
    });

    const { result: applied, account: rightAccount } = await applyOnEntity(rightState, LEFT, tx, true);
    expect(applied.ok).toBe(true);
    expect(canAutoApproveWorkspace(rightAccount.state.settlementWorkspace!, false, rightAccount)).toBe(false);

    processCommittedSettlementTransitionFollowup(
      rightAccount,
      tx,
      {
        ...rightAccount.currentFrame,
        height: 1,
        timestamp: 1_000,
        accountTxs: [tx],
      },
      true,
      LEFT,
      rightState,
      env,
    );

    expect(rightState.deferredAccountProposals?.has(LEFT) ?? false).toBe(false);
    expect(rightAccount.state.settlementWorkspace?.rightHanko).toBeUndefined();
  });

  test('settlement ops reject token ids outside the canonical Account domain', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const result = await upsert(account, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: TOKENS.MAX_TOKEN_ID + 1, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.rejection.message).toContain('SETTLEMENT_TOKEN_INVALID');
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('settlement projection bounds new token rows and preserves default credit policy', () => {
    const account = makeAccount(LEFT, RIGHT);
    const projected = projectSettlementDeltaOverrides(account, [], [{ leftIsDebtor: true, tokenId: 9, debtIndex: 0, createdSeq: 1n }]);
    const projectedDelta = projected.get(9);
    const defaultCredit = getDefaultCreditLimit(9);
    expect(projectedDelta?.leftCreditLimit).toBe(defaultCredit);
    expect(projectedDelta?.rightCreditLimit).toBe(defaultCredit);
    expect(account.state.deltas.has(9)).toBe(false);

    for (let tokenId = 2; tokenId <= LIMITS.MAX_ACCOUNT_TOKEN_ROWS; tokenId += 1) {
      putDelta(account, createDefaultDelta(tokenId));
    }
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(() => projectSettlementDeltaOverrides(account, [], [{ leftIsDebtor: true, tokenId: TOKENS.MAX_TOKEN_ID, debtIndex: 0, createdSeq: 1n }]))
      .toThrow('ACCOUNT_DELTA_ROW_LIMIT_EXCEEDED:insert');
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(account.state.deltas.has(TOKENS.MAX_TOKEN_ID)).toBe(false);
  });

  test('pure forgiveness pre-signs a post-settlement proof containing the newly observed token slot', async () => {
    const jurisdiction = makeJurisdiction('settlement-forgiveness-proof', 31337, 'a8', 'b9');
    const state = makeState(LEFT, addr('38'), jurisdiction, RIGHT);
    const tokenId = 9;
    expect(state.accounts.get(RIGHT)?.state.deltas.has(tokenId)).toBe(false);
    const before = buildAccountProofBody(state.accounts.get(RIGHT)!, TEST_CLAUSE_EVALUATOR).proofBodyHash;
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);

    const env = createEmptyEnv('settlement-forgiveness-proof');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_FORGIVENESS_SETTLEMENT_HANKO_MISSING');
    }
    const expected = forkAccountReplicaShell(account);
    putDelta(expected, createDefaultDelta(tokenId));
    expect(draft.data.postProof.proofBodyHash)
      .toBe(buildAccountProofBody(expected, TEST_CLAUSE_EVALUATOR).proofBodyHash);
    expect(draft.data.postProof.proofBodyHash)
      .not.toBe(before);
    expect(account.state.deltas.has(tokenId)).toBe(true);
    expect(draft.data.postProof.proofBodyHash)
      .toBe(buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash);
  });

  test('a first settlement Hanko cannot choose the post-settlement proposer side', async () => {
    // Both builders use workspace.lastModifiedByLeft. Accepting the other side
    // pinned a proof our deferred counter-Hanko could never match, and
    // POST_SETTLEMENT_PROOF_PIN_MISMATCH halted the Runtime after commit.
    const jurisdiction = makeJurisdiction('settlement-proposer-pin', 31337, 'ac', 'bd');
    const state = makeState(LEFT, addr('3a'), jurisdiction, RIGHT);
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const env = createEmptyEnv('settlement-proposer-pin');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_SETTLEMENT_HANKO_DRAFT_MISSING');
    }
    const modifierIsLeft = account.state.settlementWorkspace!.lastModifiedByLeft;
    expect(draft.data.postProof.proposerIsLeft).toBe(modifierIsLeft);
    const forged = transition({
      ...draft.data,
      postProof: { ...draft.data.postProof, proposerIsLeft: !modifierIsLeft, hanko: '0x1234' },
      settlementHanko: '0x5678',
    });
    const result = await applyAccountTxToMutableReplica(account, forged, true, 2_000, 0, { consensusContext: env });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected post-settlement proposer rejection');
    expect(result.rejection.message)
      .toBe(`POST_SETTLEMENT_PROOF_PROPOSER_MISMATCH:${!modifierIsLeft}:${modifierIsLeft}`);
    expect(account.state.settlementWorkspace?.postSettlementDisputeProof).toBeUndefined();
  });

  test('pure-forgiveness AccountSettled finality activates the exact projected recovery proof', async () => {
    const jurisdiction = makeJurisdiction('settlement-forgiveness-finality', 31337, 'aa', 'bb');
    const state = makeState(LEFT, addr('39'), jurisdiction, RIGHT);
    const tokenId = 9;
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      executorIsLeft: true,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    const env = createEmptyEnv('settlement-forgiveness-finality');
    installProofStack(env, state);
    const draft = buildSettlementHankoDraft(account, state, RIGHT, env).tx;
    if (draft.type !== 'settle_transition' || draft.data.kind !== 'hanko') {
      throw new Error('TEST_FORGIVENESS_SETTLEMENT_HANKO_MISSING');
    }
    const workspace = account.state.settlementWorkspace!;
    workspace.nonceAtSign = draft.data.settlementNonce;
    workspace.settlementHash = draft.data.settlementHash;
    workspace.leftHanko = '0x1234';
    workspace.rightHanko = '0x5678';
    workspace.postSettlementDisputeProof = {
      ...draft.data.postProof,
      leftHanko: '0x9abc',
      rightHanko: '0xdef0',
    };
    const event = accountSettledEvent(draft.data.settlementNonce);
    event.data.tokenId = tokenId;

    applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR);

    expect(account.state.deltas.has(tokenId)).toBe(true);
    expect(account.currentDisputeProofBodyHash).toBe(draft.data.postProof.proofBodyHash);
    expect(account.counterpartyDisputeProofBodyHash).toBe(draft.data.postProof.proofBodyHash);
    expect(account.currentDisputeProofNonce).toBe(draft.data.postProof.nonce);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('a mixed workspace containing debt forgiveness always requires explicit approval', async () => {
    const mixedForgiveness = makeAccount(LEFT, RIGHT);
    expect((await upsert(mixedForgiveness, {
      revision: 1,
      ops: [
        { type: 'r2r', tokenId: 1, amount: 4n },
        { type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n },
      ],
      executorIsLeft: true,
    })).ok).toBe(true);
    expect(canAutoApproveWorkspace(mixedForgiveness.state.settlementWorkspace!, false, mixedForgiveness)).toBe(false);
  });
}
