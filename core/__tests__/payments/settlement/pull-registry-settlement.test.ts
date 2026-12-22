import parityVectors from '../../../../rscore/fixtures/cross-j-absolute-deadline.json';
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';
import type { ClauseEvaluator } from '../../../../jurisdictions/typechain-types/ClauseEvaluator.sol/ClauseEvaluator';

import {
  resolveFinalizedCrossJurisdictionRouteLeg,
  resolveFinalizedPullFillRatio,
} from '../../../account/pull-registry-settlement';
import { BATCH_ABI, type ProofBodyStruct } from '../../../protocol/dispute/proof-body';
import { encodeInt512, encodeSignedAmount } from '../../../protocol/crypto/abi-money';
import type { CrossJurisdictionPullLeg } from '../../../types/cross-jurisdiction';
import { addr, entity, makeAccount, secret } from '../../helpers/cross-j';

const left = entity('11');
const right = entity('22');
const jurisdiction = { chainId: 1, depositoryAddress: addr('31') };
const clauseEvaluatorAddress = `0x${'44'.repeat(20)}`;
const pull: CrossJurisdictionPullLeg = {
  pullId: 'target-pull',
  deadline: 120,
  tokenId: 1,
  amount: 100n,
  signedAmount: 100n,
  fullHash: secret('41'),
  partialRoot: secret('42'),
};

const proofbody = (claimedRatio: number, signedAmount = pull.signedAmount, deadline = pull.deadline): ProofBodyStruct => ({
  watchSeed: secret('43'),
  leftResponseSeconds: 10,
  rightResponseSeconds: 20,
  offdeltas: [encodeInt512(0n)],
  tokenIds: [1n],
  transformers: [{
    transformerAddress: clauseEvaluatorAddress,
    encodedBatch: ethers.AbiCoder.defaultAbiCoder().encode(
      [ethers.ParamType.from(BATCH_ABI)],
      [{
        payment: [],
        swap: [],
        loans: [],
        pull: [{
          deltaIndex: 0,
          amount: encodeSignedAmount(signedAmount),
          claimedRatio,
          deadline,
          fullHash: pull.fullHash,
          partialRoot: pull.partialRoot,
        }],
      } satisfies ClauseEvaluator.BatchStruct],
    ),
    allowances: [],
  }],
});

const activeAccount = () => {
  const account = makeAccount(left, right, jurisdiction);
  account.activeDispute = {
    startedByLeft: true,
    initialProofbodyHash: secret('45'),
    initialNonce: 1,
    initialProposerIsLeft: true,
    disputeStartTimestamp: 100,
    disputeTimeout: 130,
    jNonce: 1,
    starterInitialArguments: '0x',
    starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
    observedOnChain: true,
  };
  return account;
};

describe('finalized Pull registry settlement parity', () => {
  test('changing only a Pull deadline changes signed bytes and rejects substitution', () => {
    // Both legs share the ladder. The deadline alone says which registry slot pays this one.
    const original = proofbody(0);
    const changed = proofbody(0, pull.signedAmount, pull.deadline + 1);
    expect(ethers.keccak256(original.transformers[0]!.encodedBatch))
      .not.toBe(ethers.keccak256(changed.transformers[0]!.encodedBatch));
    expect(() => resolveFinalizedPullFillRatio({
      account: activeAccount(), proofbody: changed, canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
      expectedPull: pull, registryFillRatio: 65535,
    })).toThrow('CROSS_J_FINAL_PULL_MISSING');
  });

  test('shared TS/Rust signed ABI settlement vectors', () => {
    for (const vector of parityVectors) {
      const account = activeAccount();
      account.activeDispute!.disputeStartTimestamp = vector.start;
      account.activeDispute!.disputeTimeout = vector.start + 30;
      const body = proofbody(vector.claimed, 100n, vector.deadline);
      expect(body.transformers[0]!.encodedBatch).toBe(vector.encodedBatch);
      expect(resolveFinalizedPullFillRatio({
        account, proofbody: body, canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
        expectedPull: { ...pull, deadline: vector.deadline }, registryFillRatio: vector.registry,
      })).toBe(vector.expected);
    }
  });

  test('selects the same leg for user and Hub projections without crossing stacks', () => {
    const route = {
      orderId: 'route-projection-parity',
      source: {
        jurisdiction: 'source-stack',
        entityId: 'source-user',
        counterpartyEntityId: 'source-hub',
        tokenId: 1,
        amount: 100n,
      },
      target: {
        jurisdiction: 'target-stack',
        entityId: 'target-hub',
        counterpartyEntityId: 'target-user',
        tokenId: 2,
        amount: 200n,
      },
    };
    for (const [self, counterparty] of [
      ['source-user', 'source-hub'],
      ['source-hub', 'source-user'],
    ]) {
      expect(resolveFinalizedCrossJurisdictionRouteLeg({
        route,
        self: self!,
        counterparty: counterparty!,
        localStack: 'source-stack',
      })).toBe('source');
    }
    for (const [self, counterparty] of [
      ['target-user', 'target-hub'],
      ['target-hub', 'target-user'],
    ]) {
      expect(resolveFinalizedCrossJurisdictionRouteLeg({
        route,
        self: self!,
        counterparty: counterparty!,
        localStack: 'target-stack',
      })).toBe('target');
    }
    expect(() => resolveFinalizedCrossJurisdictionRouteLeg({
      route,
      self: 'source-user',
      counterparty: 'source-hub',
      localStack: 'target-stack',
    })).toThrow('CROSS_J_FINALITY_LEG_MISSING');
  });

  test('the registry only ever raises the signed ratio, in either direction of the Pull', () => {
    for (const signedAmount of [100n, -100n]) {
      const settle = (claimedRatio: number, registryFillRatio: number): number => resolveFinalizedPullFillRatio({
        account: activeAccount(),
        proofbody: proofbody(claimedRatio, signedAmount),
        canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
        expectedPull: { ...pull, signedAmount },
        registryFillRatio,
      });
      expect(settle(0x1000, 0x2000)).toBe(0x2000);
      expect(settle(0x1000, 0)).toBe(0x1000);
      expect(settle(0x3000, 0x2000)).toBe(0x3000);
    }
    expect(() => resolveFinalizedPullFillRatio({
      account: activeAccount(), proofbody: proofbody(0), canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
      expectedPull: pull, registryFillRatio: 0x1_0000,
    })).toThrow('CROSS_J_REGISTRY_RATIO');
  });

  test('a final ProofBody clock mismatch fails loud', () => {
    const account = activeAccount();
    account.activeDispute!.disputeTimeout = 131;
    expect(() => resolveFinalizedPullFillRatio({
      account,
      proofbody: proofbody(0x1000),
      canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
      expectedPull: pull,
      registryFillRatio: 0,
    })).toThrow('CROSS_J_FINAL_CLOCK_MISMATCH');
  });
});
