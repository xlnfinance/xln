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
  tokenId: 1,
  amount: 100n,
  signedAmount: 100n,
  fullHash: secret('41'),
  partialRoot: secret('42'),
};

const proofbody = (signedAmount = pull.signedAmount, isSource = false): ProofBodyStruct => ({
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
          isSource,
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
  test('the leg is signed: a Source Pull never settles a Target one', () => {
    const settle = (leg: 'source' | 'target') => resolveFinalizedPullFillRatio({
      account: activeAccount(), proofbody: proofbody(pull.signedAmount, true),
      canonicalClauseEvaluatorAddress: clauseEvaluatorAddress, expectedPull: pull, leg, registryFillRatio: 65535,
    });
    expect([settle('source'), settle('target')]).toEqual([65535, 0]);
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

  test('the slot alone sets the ratio, in either direction of the Pull', () => {
    for (const signedAmount of [100n, -100n]) {
      const settle = (registryFillRatio: number): number => resolveFinalizedPullFillRatio({
        account: activeAccount(),
        proofbody: proofbody(signedAmount),
        canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
        expectedPull: { ...pull, signedAmount },
        leg: 'target',
        registryFillRatio,
      });
      expect([0, 0x2000, 65535].map(settle)).toEqual([0, 0x2000, 65535]);
      expect(() => settle(0x1_0000)).toThrow('CROSS_J_REGISTRY_RATIO');
    }
  });

  test('a final ProofBody clock mismatch fails loud', () => {
    const account = activeAccount();
    account.activeDispute!.disputeTimeout = 131;
    expect(() => resolveFinalizedPullFillRatio({
      account,
      proofbody: proofbody(),
      canonicalClauseEvaluatorAddress: clauseEvaluatorAddress,
      expectedPull: pull,
      leg: 'target',
      registryFillRatio: 0,
    })).toThrow('CROSS_J_FINAL_CLOCK_MISMATCH');
  });
});
