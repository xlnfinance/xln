import { describe, expect, test } from 'bun:test';

import { applyAccountInput } from '../../../account/consensus';
import { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
import {
  getDisputeHankoRequirementError as getRequirementError,
  type ValidatedCounterpartyDisputeHanko,
  validateCounterpartyDisputeHanko,
} from '../../../account/consensus/dispute/hanko';
import { prepareProposalProof } from '../../../account/consensus/proposal/proof';
import { accountInputPeerRejectionCode } from '../../../account/consensus/result';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';
import { createDisputeProofHashWithNonce } from '../../../protocol/dispute/proof-builder';
import { getMinimumSafeSettlementNonce } from '../../../protocol/settlement/operations';
import { createEmptyEnv } from '../../../runtime';
import { entity, installJurisdictions, makeAccount, makeJurisdiction } from '../../helpers/cross-j';

const body = `0x${'11'.repeat(32)}`;
const otherBody = `0x${'22'.repeat(32)}`;
const disputeHanko = (nonce: number, proofBodyHash = body) => ({
  hanko: '0x01',
  nonce,
  hash: `0x${'33'.repeat(32)}`,
  proofBodyHash,
  proposerIsLeft: true,
});

const getDisputeHankoRequirementError = (
  expectedBody: string,
  peerBody: string | undefined,
  peerNonce: number | undefined,
  jNonce: number,
  received: ValidatedCounterpartyDisputeHanko | undefined,
  own?: { proofBodyHash: string; nonce: number; proposerIsLeft: boolean },
  peerProposerIsLeft?: boolean,
) => {
  const account = makeAccount(entity('aa'), entity('bb'));
  account.state.jNonce = jNonce;
  if (peerBody !== undefined) account.counterpartyDisputeProofBodyHash = peerBody;
  if (peerNonce !== undefined) account.counterpartyDisputeProofNonce = peerNonce;
  if (peerProposerIsLeft !== undefined) account.counterpartyDisputeProofProposerIsLeft = peerProposerIsLeft;
  if (own) {
    account.currentDisputeProofBodyHash = own.proofBodyHash;
    account.currentDisputeProofNonce = own.nonce;
    account.currentDisputeProofProposerIsLeft = own.proposerIsLeft;
  }
  return getRequirementError(account, expectedBody, received);
};

describe('counterparty dispute Hanko monotonicity', () => {
  test.each([5, Number.MAX_SAFE_INTEGER - 1])(
    'restored peer nonce %s governs the next actual proposal',
    async nonce => {
      const account = makeAccount(entity('aa'), entity('bb'));
      account.counterpartyDisputeProofNonce = nonce;
      const env = createEmptyEnv(`restored-peer-proof-${nonce}`);
      installJurisdictions(env, makeJurisdiction('proof', 31_337, 'dd', 'ee'));
      const result = prepareProposalProof(env.state, account, { ...account });
      if (nonce === Number.MAX_SAFE_INTEGER - 1) {
        expect(result).toMatchObject({
          ok: false,
          rejection: { message: `SETTLEMENT_NONCE_EXHAUSTED:${Number.MAX_SAFE_INTEGER}` },
        });
        expect(account.currentDisputeHash).toBeUndefined();
      } else {
        if ('ok' in result) throw new Error('EXPECTED_FRESH_PROPOSAL_PROOF');
        expect(result.hanko).toBeUndefined();
        expect(result.proofNonce).toBe(nonce + 1);
      }
    },
  );

  test('accepts a fresh Hanko and an exact unconsumed retry', () => {
    expect(getDisputeHankoRequirementError(body, undefined, undefined, 4, disputeHanko(5))).toBeUndefined();
    expect(getDisputeHankoRequirementError(body, body, 5, 4, disputeHanko(5))).toBeUndefined();
  });

  test('rejects finalized, regressing, and same-nonce retargeted Hankos', () => {
    expect(getDisputeHankoRequirementError(body, body, 5, 5, disputeHanko(5))).toContain(
      'DISPUTE_HANKO_NONCE_ALREADY_FINALIZED',
    );
    expect(getDisputeHankoRequirementError(body, body, 7, 4, disputeHanko(6))).toContain(
      'DISPUTE_HANKO_NONCE_REGRESSION',
    );
    expect(getDisputeHankoRequirementError(otherBody, body, 5, 4, disputeHanko(5, otherBody))).toContain(
      'DISPUTE_HANKO_NONCE_REUSE',
    );
  });

  test('routes the heightless peer lane by proof nonce without halting Runtime', async () => {
    const leftEntity = entity('aa');
    const rightEntity = entity('bb');
    const account = makeAccount(leftEntity, rightEntity);
    account.state.jNonce = 4;
    const proofNonce = 5;
    const env = createEmptyEnv('standalone-dispute-heightless-lane');
    installJurisdictions(env, makeJurisdiction('heightless-lane', 31_337, 'dd', 'ee'));
    const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account);
    account.currentDisputeProofBodyHash = proofBodyHash;
    const hash = createDisputeProofHashWithNonce(account.state, proofBodyHash, account.state.domain, proofNonce, true);
    const baseContext = createAccountConsensusContext(env);
    const context = {
      ...baseContext,
      verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) => ({
        valid: true,
        entityId: expectedEntityId,
      }),
    };
    const result = await applyAccountInput(context, account, {
      kind: 'dispute',
      fromEntityId: rightEntity,
      toEntityId: leftEntity,
      domain: account.state.domain,
      disputeConfig: account.state.disputeConfig,
      watchSeed: account.state.watchSeed,
      disputeHanko: {
        hanko: '0x01',
        hash,
        proofBodyHash,
        proofNonce,
        proposerIsLeft: true,
      },
    });

    expect(accountInputPeerRejectionCode(result)).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(account.counterpartyDisputeProofNonce).toBe(proofNonce);
    expect(account.counterpartyDisputeProofBodyHash).toBe(proofBodyHash);
    // A restored signing cursor can lag an already-accepted peer witness.
    // Fresh proposals and ACKs must still supersede that witness on-chain.
    expect(getMinimumSafeSettlementNonce(account)).toBeGreaterThan(proofNonce);
  });

  test.each(['pending frame', 'signed settlement'] as const)(
    'a standalone proof cannot overtake the nonce of a %s',
    async (reservation) => {
      const account = makeAccount(entity('aa'), entity('bb'));
      account.currentDisputeProofBodyHash = body;
      // Nonce 5 is already chosen. Accepting the peer's 7 would make the exact
      // pending frame impossible to replay, so no later ACK could commit it.
      if (reservation === 'pending frame') account.pendingFrame = { ...account.currentFrame, height: 1 };
      else account.state.settlementWorkspace = { nonceAtSign: 5 } as typeof account.state.settlementWorkspace;
      const context = {
        ...createAccountConsensusContext(createEmptyEnv('standalone-dispute-reserved-nonce')),
        verifyHanko: async (_hanko: string, _hash: string, expectedEntityId: string) => ({
          valid: true,
          entityId: expectedEntityId,
        }),
      };
      const result = await applyAccountInput(context, account, {
        kind: 'dispute',
        fromEntityId: entity('bb'),
        toEntityId: entity('aa'),
        domain: account.state.domain,
        disputeConfig: account.state.disputeConfig,
        watchSeed: account.state.watchSeed,
        disputeHanko: {
          hanko: '0x01',
          hash: createDisputeProofHashWithNonce(account.state, body, account.state.domain, 7, true),
          proofBodyHash: body,
          proofNonce: 7,
          proposerIsLeft: true,
        },
      });
      expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_DISPUTE_HANKO_INVALID');
      expect(account.counterpartyDisputeProofNonce).toBeUndefined();
    },
  );

  test('rejects the contract-reserved nonce before advancing the local reservation', async () => {
    const leftEntity = entity('aa');
    const rightEntity = entity('bb');
    const account = makeAccount(leftEntity, rightEntity);
    const before = { ...account, proofHeader: { ...account.proofHeader } };
    const result = await applyAccountInput(
      createAccountConsensusContext(createEmptyEnv('reserved-dispute-nonce')),
      account,
      {
        kind: 'dispute',
        fromEntityId: rightEntity,
        toEntityId: leftEntity,
        domain: account.state.domain,
        disputeConfig: account.state.disputeConfig,
        watchSeed: account.state.watchSeed,
        disputeHanko: {
          hanko: '0x01',
          hash: body,
          proofBodyHash: body,
          proofNonce: Number.MAX_SAFE_INTEGER,
          proposerIsLeft: true,
        },
      },
    );
    expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_DISPUTE_HANKO_INVALID');
    expect(account).toEqual(before);
  });

  test('rejects a peer proposal before commit when its ACK nonce would be exhausted', async () => {
    const account = makeAccount(entity('aa'), entity('bb'));
    const witness = {
      hanko: '0x01',
      hash: body,
      proofBodyHash: body,
      proofNonce: Number.MAX_SAFE_INTEGER - 1,
      proposerIsLeft: false,
    };
    await expect(
      validateCounterpartyDisputeHanko(
        account,
        {
          kind: 'ack_frame',
          fromEntityId: account.state.rightEntity,
          toEntityId: account.state.leftEntity,
          domain: account.state.domain,
          disputeConfig: account.state.disputeConfig,
          watchSeed: account.state.watchSeed,
          proposal: { frame: account.currentFrame, frameHanko: '0x01', disputeHanko: witness },
        },
        witness,
        'PEER_PROPOSAL',
        createAccountConsensusContext(createEmptyEnv('peer-exhausted-ack')),
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNT_INPUT_DISPUTE_HANKO_INVALID' });
    expect(account.counterpartyDisputeProofNonce).toBeUndefined();
  });

  test('rejects a conflicting body whose dispute Hanko does not beat our live locally-issued proof (Account.sol:1392-1398)', () => {
    const localIssuedLeft = { proofBodyHash: body, nonce: 7, proposerIsLeft: true };
    const localIssuedRight = { proofBodyHash: body, nonce: 7, proposerIsLeft: false };

    // Lower nonce or equal nonce with same/losing side would revert on-chain with E2().
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, { ...disputeHanko(6, otherBody), proposerIsLeft: true }, localIssuedLeft),
    ).toContain('DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF');
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, { ...disputeHanko(7, otherBody), proposerIsLeft: true }, localIssuedLeft),
    ).toContain('DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF');
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, { ...disputeHanko(7, otherBody), proposerIsLeft: false }, localIssuedRight),
    ).toContain('DISPUTE_HANKO_DOES_NOT_SUPERSEDE_LOCAL_PROOF');
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, undefined, localIssuedLeft),
    ).toContain('DISPUTE_HANKO_REQUIRED_TO_SUPERSEDE_LOCAL_PROOF');

    // Higher nonce, equal nonce with LEFT beating RIGHT, or exact same body are accepted.
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, { ...disputeHanko(8, otherBody), proposerIsLeft: false }, localIssuedLeft),
    ).toBeUndefined();
    expect(
      getDisputeHankoRequirementError(otherBody, body, 5, 4, { ...disputeHanko(7, otherBody), proposerIsLeft: true }, localIssuedRight),
    ).toBeUndefined();
    expect(
      getDisputeHankoRequirementError(body, body, 5, 4, { ...disputeHanko(7, body), proposerIsLeft: true }, localIssuedLeft),
    ).toBeUndefined();
  });

  test('M2 rejects equal-nonce proposerIsLeft regression from LEFT to RIGHT', () => {
    expect(
      getDisputeHankoRequirementError(
        body,
        body,
        5,
        4,
        { ...disputeHanko(5, body), proposerIsLeft: false },
        undefined,
        true,
      ),
    ).toContain('DISPUTE_HANKO_NONCE_REGRESSION');
    expect(
      getDisputeHankoRequirementError(
        body,
        body,
        5,
        4,
        { ...disputeHanko(5, body), proposerIsLeft: true },
        undefined,
        false,
      ),
    ).toBeUndefined();
  });
});
