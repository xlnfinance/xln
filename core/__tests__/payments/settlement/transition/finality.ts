import { expect } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../../account/tx/apply';
import { canonicalAccountJClaimTx } from '../../../../account/j-claims/pending';
import { applyAccountInput } from '../../../../account/consensus';
import { accountInputPeerRejectionCode } from '../../../../account/consensus/result';
import { computeFrameHash } from '../../../../account/consensus/frame/hash';
import { computeAccountStateRoot } from '../../../../account/commitment/state-root';
import { safeStringify } from '../../../../protocol/serialization';
import { buildAccountProofBody } from '../../../../protocol/dispute/proof-builder';
import { createEmptyEnv } from '../../../../runtime';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { createDefaultDelta } from '../../../../account/state/delta';
import { LIMITS, TOKENS } from '../../../../config/constants';
import { addReplica, addr, entity, makeAccount, makeJurisdiction, makeState } from '../../../helpers/cross-j';
import {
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
  signedWorkspaceAccount,
  accountSettledEvent,
} from './fixtures';

export function registerFinality(test: typeof import('bun:test').test): void {
  /** A submitted token-1 settlement at nonce 1, and a claim of one block by both sides. */
  const submittedSettlement = async () => {
    const env = createEmptyEnv('settlement-transition-finalized-claim');
    const jurisdiction = makeJurisdiction('settlement-transition', 31337, 'a1', 'b2');
    const signer = addr('37');
    const state = makeState(LEFT, signer, jurisdiction, RIGHT);
    addReplica(env, state, signer);
    installProofStack(env, state);
    expect((await upsertOnState(state, RIGHT, {
      revision: 1,
      ops: [{ type: 'r2r', tokenId: 1, amount: 4n }],
      executorIsLeft: false,
    })).ok).toBe(true);
    const account = writableAccount(state, RIGHT);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.status = 'submitted';
    account.state.settlementWorkspace!.nonceAtSign = 1;
    account.state.settlementWorkspace!.settlementHash = `0x${'70'.repeat(32)}`;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x5678',
      rightHanko: '0x9abc',
      disputeHash: `0x${'72'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 2,
    };
    const prepareClaim = (jHeight: number, tokenIds: number[]) => canonicalAccountJClaimTx({
      type: 'j_event_claim' as const,
      data: {
        jHeight,
        jBlockHash: `0x${String(jHeight).padStart(64, '0')}`,
        events: tokenIds.map(tokenId => ({
          type: 'AccountSettled' as const,
          data: {
            leftEntity: LEFT,
            rightEntity: RIGHT,
            tokenId,
            leftReserve: '0',
            rightReserve: '0',
            collateral: tokenId === 1 ? '0' : '1',
            ondelta: '0',
            nonce: 1,
          },
        })),
      },
    });
    const claimBlock = async (byLeft: boolean, jHeight: number, tokenIds: number[]) => {
      return applyAccountTxToMutableReplica(
        account,
        prepareClaim(jHeight, tokenIds),
        byLeft,
        2_000,
        0,
        { consensusContext: createAccountConsensusContext(env) },
      );
    };
    return { env, account, prepareClaim, claimBlock };
  };

  test('bilaterally finalized AccountSettled claim deletes the submitted optional workspace', async () => {
    const { account, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 7, [1])).ok).toBe(true);
    expect((await claimBlock(false, 7, [1])).ok).toBe(true);

    expect(account.state.lastFinalizedJHeight).toBe(7);
    expect(account.state.pendingJClaims.size).toBe(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
  });

  test('a later 1-wei deposit of another token cannot finalize before the settlement itself', async () => {
    const { account, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 7, [1])).ok).toBe(true);
    expect((await claimBlock(true, 8, [2])).ok).toBe(true);
    // Block 8 carries the same nonce 1. Its finality would prune the claim of
    // block 7, so token 1 would keep collateral that the chain already paid out.
    const skipped = await claimBlock(false, 8, [2]);
    expect(skipped.ok).toBe(false);
    expect(!skipped.ok && skipped.rejection.message).toContain('J_CLAIM_SKIPS_SETTLEMENT:jHeight=8:token=1');
    expect(account.state.settlementWorkspace?.status).toBe('submitted');
    expect(account.state.lastFinalizedJHeight).toBe(0);

    expect((await claimBlock(false, 7, [1])).ok).toBe(true);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect((await claimBlock(false, 8, [2])).ok).toBe(true);
    expect(account.state.lastFinalizedJHeight).toBe(8);
  });

  test('a signed peer frame with such a claim is dropped, not disputed with a spent nonce', async () => {
    const { env, account, prepareClaim, claimBlock } = await submittedSettlement();
    expect((await claimBlock(true, 8, [2])).ok).toBe(true);
    account.currentHeight = 1;
    account.currentFrame = { ...account.currentFrame, height: 1, stateHash: `0x${'91'.repeat(32)}` };
    account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
    const frame = {
      height: 2,
      timestamp: 2_000,
      jHeight: 0,
      accountTxs: [prepareClaim(8, [2])],
      prevFrameHash: account.currentFrame.stateHash,
      accountStateRoot: computeAccountStateRoot(account.state),
      stateHash: '',
    };
    frame.stateHash = computeFrameHash(frame);
    const before = safeStringify(account);
    const result = await applyAccountInput({
      ...createAccountConsensusContext(env),
      verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) =>
        ({ valid: true, entityId: expectedEntityId }),
    }, account, {
      kind: 'ack_frame',
      fromEntityId: RIGHT,
      toEntityId: LEFT,
      domain: { ...account.state.domain },
      disputeConfig: { ...account.state.disputeConfig },
      watchSeed: account.state.watchSeed,
      proposal: { frame, frameHanko: `0x${'66'.repeat(65)}` },
    });
    expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_FRAME_J_CLAIM_SKIPS_SETTLEMENT');
    expect(safeStringify(account)).toBe(before);
  });

  test('older AccountSettled nonce retains a newer signed workspace and does not activate its proof', async () => {
    const account = await signedWorkspaceAccount(10);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(9)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(9);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('R2C AccountSettled nonce zero retains a signed workspace for nonce one', async () => {
    const account = await signedWorkspaceAccount(1);
    const workspaceHash = account.state.settlementWorkspace!.workspaceHash;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(0)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(0);
    expect(account.state.settlementWorkspace?.workspaceHash).toBe(workspaceHash);
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('AccountSettled finality rejects an event for a different bilateral pair before mutation', async () => {
    const account = await signedWorkspaceAccount(10);
    const event = accountSettledEvent(10);
    event.data.leftEntity = entity('33');
    event.data.collateral = '99';

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR))
      .toThrow('ACCOUNT_SETTLED_PAIR_MISMATCH');

    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.get(1)?.collateral).toBe(0n);
    expect(account.state.settlementWorkspace).toBeDefined();
  });

  test('AccountSettled finality rejects out-of-domain tokens before mutation', () => {
    const account = makeAccount(LEFT, RIGHT);
    const event = accountSettledEvent(1);
    event.data.tokenId = TOKENS.MAX_TOKEN_ID + 1;
    event.data.collateral = '99';

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR))
      .toThrow('SETTLEMENT_TOKEN_INVALID:AccountSettled');
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.has(event.data.tokenId)).toBe(false);
  });

  test('unsolicited AccountSettled custody cannot consume the token-row budget', () => {
    const account = makeAccount(LEFT, RIGHT);
    for (let tokenId = 2; tokenId <= LIMITS.MAX_ACCOUNT_TOKEN_ROWS; tokenId += 1) {
      putDelta(account, createDefaultDelta(tokenId));
    }
    const event = accountSettledEvent(0);
    event.data.tokenId = TOKENS.MAX_TOKEN_ID;
    event.data.collateral = '99';

    applyFinalizedAccountJEvents(account, RIGHT, [event], TEST_CLAUSE_EVALUATOR);
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.size).toBe(LIMITS.MAX_ACCOUNT_TOKEN_ROWS);
    expect(account.state.deltas.has(TOKENS.MAX_TOKEN_ID)).toBe(false);
    expect(account.state.deltas.get(1)?.collateral).toBe(0n);
  });

  test('matching AccountSettled nonce clears the workspace and activates its next proof', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(10);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBe(`0x${'82'.repeat(32)}`);
    expect(account.currentDisputeProofHanko).toBe('0x9abc');
    expect(account.counterpartyDisputeProofHanko).toBe('0xdef0');
    expect(account.proofHeader.nextProofNonce).toBe(12);
  });

  test('an executor that withholds its N+1 proof half cannot halt finality of its settlement', async () => {
    const account = await signedWorkspaceAccount(10);
    const proof = account.state.settlementWorkspace!.postSettlementDisputeProof!;
    expect(account.state.settlementWorkspace!.executorIsLeft).toBe(false);
    const ownHanko = proof.leftHanko;
    delete proof.rightHanko;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.jNonce).toBe(10);
    expect(account.currentDisputeProofNonce).toBe(11);
    expect(account.currentDisputeProofHanko).toBe(ownHanko);
    expect(account.counterpartyDisputeProofNonce ?? 0).toBeLessThan(11);
    expect(account.proofHeader.nextProofNonce).toBeGreaterThan(11);
  });

  test('matching AccountSettled finality never rolls a newer signed proof frontier backward', async () => {
    const account = await signedWorkspaceAccount(2);
    account.currentDisputeProofNonce = 4;
    account.currentDisputeProofHanko = '0xaaaa';
    account.currentDisputeProofBodyHash = `0x${'a1'.repeat(32)}`;
    account.currentDisputeHash = `0x${'a2'.repeat(32)}`;
    account.counterpartyDisputeProofNonce = 5;
    account.counterpartyDisputeProofHanko = '0xbbbb';
    account.counterpartyDisputeProofBodyHash = `0x${'b1'.repeat(32)}`;
    account.counterpartyDisputeHash = `0x${'b2'.repeat(32)}`;
    account.proofHeader.nextProofNonce = 6;

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(2)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(2);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeProofNonce).toBe(4);
    expect(account.currentDisputeProofHanko).toBe('0xaaaa');
    expect(account.currentDisputeProofBodyHash).toBe(`0x${'a1'.repeat(32)}`);
    expect(account.currentDisputeHash).toBe(`0x${'a2'.repeat(32)}`);
    expect(account.counterpartyDisputeProofNonce).toBe(5);
    expect(account.counterpartyDisputeProofHanko).toBe('0xbbbb');
    expect(account.counterpartyDisputeProofBodyHash).toBe(`0x${'b1'.repeat(32)}`);
    expect(account.counterpartyDisputeHash).toBe(`0x${'b2'.repeat(32)}`);
    expect(account.proofHeader.nextProofNonce).toBe(6);
  });

  test('matching finality rejects a post-settlement proof that is not exactly nonce plus one', async () => {
    const account = await signedWorkspaceAccount(10);
    account.state.settlementWorkspace!.postSettlementDisputeProof!.nonce = 12;

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR))
      .toThrow('POST_SETTLEMENT_PROOF_NONCE_MISMATCH');

    expect(account.state.settlementWorkspace).toBeDefined();
    expect(account.currentDisputeHash).toBeUndefined();
  });

  test('a signed workspace without its exact settlement nonce fails loud at finality', async () => {
    const account = await signedWorkspaceAccount(10);
    delete account.state.settlementWorkspace!.nonceAtSign;

    expect(() => applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(10)], TEST_CLAUSE_EVALUATOR))
      .toThrow('SETTLEMENT_SIGNED_NONCE_MISSING');

    expect(account.state.settlementWorkspace).toBeDefined();
    expect(account.currentDisputeHash).toBeUndefined();
  });

  test('AccountSettled finality clears an unsigned workspace whose holds were based on old state', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsert(account, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(1)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(1);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('R2C AccountSettled nonce zero clears an unsigned workspace with stale capacity holds', async () => {
    const account = makeAccount(LEFT, RIGHT);
    putDelta(account, { ...account.state.deltas.get(1)!, collateral: 100n, ondelta: 100n });
    expect(
      (
        await upsert(account, {
          revision: 1,
          ops: [{ type: 'c2r', tokenId: 1, amount: 4n }],
          executorIsLeft: false,
        })
      ).ok,
    ).toBe(true);
    expect(account.state.jNonce).toBe(0);
    expect(account.state.deltas.get(1)?.leftHold).toBe(4n);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(0)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(0);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
  });

  test('multi-token AccountSettled events sharing one nonce finalize as one settlement', async () => {
    const account = makeAccount(LEFT, RIGHT);
    const token2 = createDefaultDelta(2);
    token2.leftCreditLimit = 100n;
    token2.rightCreditLimit = 100n;
    putDelta(account, token2);
    expect((await upsert(account, {
      revision: 1,
      ops: [
        { type: 'r2r', tokenId: 1, amount: 4n },
        { type: 'r2r', tokenId: 2, amount: 2n },
      ],
      executorIsLeft: false,
    })).ok).toBe(true);
    account.state.settlementWorkspace!.leftHanko = '0x1234';
    account.state.settlementWorkspace!.rightHanko = '0x5678';
    account.state.settlementWorkspace!.nonceAtSign = 10;
    account.state.settlementWorkspace!.postSettlementDisputeProof = {
      leftHanko: '0x9abc',
      rightHanko: '0xdef0',
      disputeHash: `0x${'84'.repeat(32)}`,
      proofBodyHash: buildAccountProofBody(account, TEST_CLAUSE_EVALUATOR).proofBodyHash,
      nonce: 11,
    };
    const token2Event = accountSettledEvent(10);
    token2Event.data.tokenId = 2;
    token2Event.data.collateral = '25';
    token2Event.data.ondelta = '7';

    applyFinalizedAccountJEvents(
      account,
      RIGHT,
      [accountSettledEvent(10), token2Event],
      TEST_CLAUSE_EVALUATOR,
    );

    expect(account.state.jNonce).toBe(10);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.state.deltas.get(1)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(2)?.leftHold).toBe(0n);
    expect(account.state.deltas.get(2)?.collateral).toBe(25n);
    expect(account.state.deltas.get(2)?.ondelta).toBe(7n);
    expect(account.currentDisputeHash).toBe(`0x${'84'.repeat(32)}`);
  });

  test('newer AccountSettled nonce clears a stale workspace without activating its post proof', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [accountSettledEvent(12)], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(12);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
    expect(account.counterpartyDisputeProofHanko).toBeUndefined();
  });

  test('the highest nonce in a multi-event finalized claim governs post-proof activation', async () => {
    const account = await signedWorkspaceAccount(10);

    applyFinalizedAccountJEvents(account, RIGHT, [
      accountSettledEvent(10),
      accountSettledEvent(12),
    ], TEST_CLAUSE_EVALUATOR);

    expect(account.state.jNonce).toBe(12);
    expect(account.state.settlementWorkspace).toBeUndefined();
    expect(account.currentDisputeHash).toBeUndefined();
    expect(account.currentDisputeProofHanko).toBeUndefined();
  });

  test('AccountSettled finality rejects missing or unsafe nonces loudly', async () => {
    const invalidNonces = [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const nonce of invalidNonces) {
      const account = await signedWorkspaceAccount(10);
      const invalidEvent = accountSettledEvent(10) as unknown as {
        type: 'AccountSettled';
        data: Record<string, unknown>;
      };
      invalidEvent.data['nonce'] = nonce;
      expect(() => applyFinalizedAccountJEvents(
        account,
        RIGHT,
        [invalidEvent as never],
        TEST_CLAUSE_EVALUATOR,
      )).toThrow('ACCOUNT_SETTLED_NONCE_INVALID');
    }
  });
}
