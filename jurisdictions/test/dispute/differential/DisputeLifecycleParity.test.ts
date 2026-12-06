/**
 * Dispute -> counter -> finalization: production TS decision functions against
 * Depository.processBatch on the same neutral steps.
 *
 * Account A (LEFT starts, RIGHT-proposed initial at nonce 1):
 *   - COUNTER_SEQUENCE: `batchAddCounterDispute` (core/jurisdiction/machine/batch/index.ts)
 *     vs Court._registerCounterDispute; verdict and selected (nonce, proposer, body) compared.
 *   - freeze: canProcessAccountTxForDisputeStatus vs settlement E6 while disputed.
 *   - deadline: counter strictly before T accepted, at T rejected; selected-counter
 *     finalization gated by classifyFinalizationChainTimeGate vs chain at T-2 / T.
 *   - payout of the selected counter body == deriveDelta (fresh state wins).
 *   - post-finality nonce: getNextSettlementNonce and getDisputeHankoRequirementError
 *     fed the chain-read nonce vs chain settlement / re-start verdicts.
 * Account B (RIGHT starts, LEFT-proposed initial): unilateral timeout gate at
 *   T-1 / T and chain-identity mismatches.
 */
import hre from 'hardhat';
import { expect } from 'chai';
import { deriveDelta, isLeftEntity } from '../../../../core/account/utils.ts';
import { canProcessAccountTxForDisputeStatus } from '../../../../core/account/consensus/dispute/policy.ts';
import { getDisputeHankoRequirementError } from '../../../../core/account/consensus/dispute/hanko.ts';
import { getNextSettlementNonce } from '../../../../core/protocol/settlement/operations.ts';
import { buildAccountProofBody, createDisputeProofHashWithNonce, createSettlementHashWithNonce } from '../../../../core/protocol/dispute/proof-builder.ts';
import { batchAddCounterDispute, initJBatch, type JBatch } from '../../../../core/jurisdiction/machine/batch/index.ts';
import { classifyFinalizationChainTimeGate } from '../../../../core/jurisdiction/adapter/rpc/write/rpc-submission.ts';
import { computeAccountKey } from '../../../../core/jurisdiction/adapter/events/contract-codec.ts';
import { decodeInt512, decodeUint768 } from '../../../../core/protocol/crypto/abi-money.ts';
import { COUNTER_SEQUENCE } from '../../../../core/__tests__/security/dispute/parity/parity-vectors.ts';
import type { AccountReplica, Delta } from '../../../../core/types/account.ts';
import {
  batchWith,
  deployParityStand,
  fundAccount,
  orderPair,
  parityAccount,
  signFullSingleSigner,
  singleSignerActor,
  submitBatch,
  submitBatchAt,
  verdictName,
  zeroDelta,
  type Actor,
  type ChainVerdict,
  type Stand,
} from './parity-stand.ts';

const { ethers } = await hre.network.getOrCreate('hardhat');
const abi = ethers.AbiCoder.defaultAbiCoder();
const TOKEN_ID = 1;
const RESPONSE = { left: 40, right: 60 } as const;
const NO_ARGUMENTS = abi.encode(['bytes[]'], [[]]);
const FUNDING = { tokenId: TOKEN_ID, collateral: 1_000n, ondelta: 300n } as const;
const OFFDELTA = { initial: 0n, a: 200n, b: -100n } as const;

/**
 * Declared correspondence between production TS error codes and the chain's
 * custom errors for the same rule. A TS code missing here fails the test.
 */
const TS_TO_CHAIN_ERROR: Readonly<Record<string, string>> = {
  J_COUNTER_DISPUTE_NONCE_REGRESSION: 'E2',
  J_COUNTER_DISPUTE_ROLE_REGRESSION: 'E2',
  J_COUNTER_DISPUTE_HASH_CONFLICT: 'E9',
  J_COUNTER_DISPUTE_INITIAL_BINDING_CONFLICT: 'E9',
  DISPUTE_FINALIZATION_CHAIN_IDENTITY_MISMATCH: 'E2|E9',
  DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME: 'E2',
  DISPUTE_HANKO_NONCE_ALREADY_FINALIZED: 'E2',
};

type Body = Readonly<{ account: AccountReplica; delta: Delta; hash: string; struct: JBatch['counterDisputes'][number]['counterProofbody'] }>;
type Fixture = Readonly<{ left: Actor; right: Actor; accountKey: string; watchSeed: string; bodies: Readonly<Record<'initial' | 'a' | 'b', Body>> }>;

const setupAccount = async (stand: Stand, label: string): Promise<Fixture> => {
  const [left, right] = orderPair(singleSignerActor(`lifecycle:${label}:a`), singleSignerActor(`lifecycle:${label}:b`));
  const accountKey = computeAccountKey(left.entityId, right.entityId);
  await fundAccount(stand, left, right, [FUNDING]);
  const onchain = await stand.depository._collaterals(accountKey, TOKEN_ID);
  const watchSeed = ethers.keccak256(ethers.toUtf8Bytes(`xln:t4-parity:lifecycle:${label}`));
  const body = (offdelta: bigint): Body => {
    const delta = zeroDelta(TOKEN_ID, { collateral: onchain.collateral, ondelta: decodeInt512(onchain.ondelta), offdelta });
    const account = parityAccount(left, right, stand.domain, watchSeed, [delta], RESPONSE);
    const proof = buildAccountProofBody(account, stand.clauseEvaluator);
    return { account, delta, hash: proof.proofBodyHash, struct: proof.proofBodyStruct };
  };
  return { left, right, accountKey, watchSeed, bodies: { initial: body(OFFDELTA.initial), a: body(OFFDELTA.a), b: body(OFFDELTA.b) } };
};

const digestFor = (stand: Stand, body: Body, nonce: number, proposerIsLeft: boolean): string =>
  createDisputeProofHashWithNonce(body.account.state, body.hash, stand.domain, nonce, proposerIsLeft);

const startBatch = (stand: Stand, fixture: Fixture, counterentity: Actor, nonce: number, proposerIsLeft: boolean): JBatch =>
  batchWith({ disputeStarts: [{
    counterentity: counterentity.entityId,
    nonce,
    proposerIsLeft,
    proofbodyHash: fixture.bodies.initial.hash,
    initialProofbody: fixture.bodies.initial.struct,
    watchSeed: fixture.watchSeed,
    sig: signFullSingleSigner(counterentity, digestFor(stand, fixture.bodies.initial, nonce, proposerIsLeft)),
    starterInitialArguments: NO_ARGUMENTS,
    starterCounterArguments: '0x',
    starterCounterProofCommitment: ethers.ZeroHash,
  }] });

const chainAccount = async (stand: Stand, fixture: Fixture) => {
  const info = await stand.depository._accounts(fixture.accountKey);
  return {
    nonce: info.nonce,
    disputeHash: info.disputeHash,
    disputeTimeout: info.disputeTimeout,
    disputeStartTimestamp: info.disputeStartTimestamp,
    disputeInitialProofbodyHash: info.disputeInitialProofbodyHash,
    disputeStartedByLeft: info.disputeStartedByLeft,
    selectedCounter: { nonce: info.disputeCounterNonce, proposerIsLeft: info.disputeCounterProposerIsLeft, bodyHash: info.disputeCounterProofbodyHash },
  };
};

const jsonOf = (value: unknown): string =>
  JSON.stringify(value, (_, item) => (typeof item === 'bigint' ? item.toString() : item instanceof Uint8Array ? ethers.hexlify(item) : item));

/** TS error token: the stable code before the first ':' of the thrown message or returned result. */
const tsCode = (message: string): string => message.split(':')[0]!.trim();
const chainOutcome = (verdict: ChainVerdict, event: string): string =>
  verdict.accepted ? (verdict.eventNames.includes(event) ? 'applied' : 'no-op') : `rejected:${verdict.error}`;
const tsAsChain = (code: string): string => {
  const mapped = TS_TO_CHAIN_ERROR[code];
  if (!mapped) throw new Error(`PARITY_UNMAPPED_TS_CODE:${code}`);
  return mapped;
};
const expectRejectionPair = (tsCodeValue: string, chain: ChainVerdict): void => {
  expect(chain.accepted, `chain accepted what TS rejected with ${tsCodeValue}`).to.equal(false);
  if (!chain.accepted) expect(tsAsChain(tsCodeValue).split('|')).to.include(chain.error);
};

const payoutOf = async (stand: Stand, fixture: Fixture) => {
  const [leftReserve, rightReserve, leftDebt, rightDebt] = await Promise.all([
    stand.depository._reserves(fixture.left.entityId, TOKEN_ID),
    stand.depository._reserves(fixture.right.entityId, TOKEN_ID),
    stand.depository.debtOutstanding(fixture.left.entityId, TOKEN_ID),
    stand.depository.debtOutstanding(fixture.right.entityId, TOKEN_ID),
  ]);
  return { leftReserve, rightReserve, leftDebt: decodeUint768(leftDebt), rightDebt: decodeUint768(rightDebt) };
};
const tsPayoutOf = (fixture: Fixture, delta: Delta) => {
  const leftView = deriveDelta(delta, isLeftEntity(fixture.left.entityId, fixture.right.entityId));
  const rightView = deriveDelta(delta, isLeftEntity(fixture.right.entityId, fixture.left.entityId));
  return { leftReserve: leftView.outCollateral, rightReserve: rightView.outCollateral, leftDebt: leftView.inOwnCredit, rightDebt: rightView.inOwnCredit };
};

describe('T4 differential: dispute lifecycle TS == Solidity', function () {
  this.timeout(600_000);
  let stand: Stand;

  before(async () => {
    stand = await deployParityStand();
  });

  describe('account A: counter sequence, freeze, deadline, selected-counter payout, post-finality nonce', () => {
    let fixture: Fixture;
    let timeout: bigint;
    const tsBatch = initJBatch();
    const counterBatch = (step: Readonly<{ counterNonce: number; proposerIsLeft: boolean; body: 'a' | 'b'; bindsInitial?: false }>) => {
      const body = fixture.bodies[step.body];
      return {
        counterentity: fixture.left.entityId,
        initialNonce: 1,
        initialProofbodyHash: step.bindsInitial === false ? fixture.bodies.b.hash : fixture.bodies.initial.hash,
        counterNonce: step.counterNonce,
        proposerIsLeft: step.proposerIsLeft,
        counterProofbody: body.struct,
        sig: signFullSingleSigner(fixture.left, digestFor(stand, body, step.counterNonce, step.proposerIsLeft)),
      };
    };

    const bodyHashOfStruct = (struct: unknown): string => {
      const found = (['a', 'b'] as const).find(key => jsonOf(fixture.bodies[key].struct) === jsonOf(struct));
      if (!found) throw new Error('PARITY_UNKNOWN_COUNTER_BODY');
      return fixture.bodies[found].hash;
    };

    before(async () => {
      fixture = await setupAccount(stand, 'A');
    });

    it('start: LEFT submits RIGHT-signed initial at nonce 1; timeout = start + leftResponse + rightResponse', async () => {
      const verdict = await submitBatch(stand, fixture.left, startBatch(stand, fixture, fixture.right, 1, false));
      expect(verdictName(verdict)).to.equal('accepted');
      const account = await chainAccount(stand, fixture);
      expect(account.disputeStartedByLeft).to.equal(true);
      expect(account.disputeInitialProofbodyHash).to.equal(fixture.bodies.initial.hash);
      expect(account.disputeTimeout - account.disputeStartTimestamp).to.equal(BigInt(RESPONSE.left + RESPONSE.right));
      timeout = account.disputeTimeout;
    });

    it('evm-only counter guards before any counter is selected', async () => {
      const ok = counterBatch({ counterNonce: 2, proposerIsLeft: false, body: 'a' });
      const cases: ReadonlyArray<readonly [string, Actor, JBatch, string]> = [
        ['starter cannot counter its own dispute', fixture.left,
          batchWith({ counterDisputes: [{ ...ok, counterentity: fixture.right.entityId, sig: signFullSingleSigner(fixture.right, digestFor(stand, fixture.bodies.a, 2, false)) }] }), 'E2'],
        ['equal initial nonce: RIGHT cannot replace RIGHT initial', fixture.right,
          batchWith({ counterDisputes: [{ ...ok, counterNonce: 1, sig: signFullSingleSigner(fixture.left, digestFor(stand, fixture.bodies.a, 1, false)) }] }), 'E2'],
        ['counter signed by the submitter, not the starter', fixture.right,
          batchWith({ counterDisputes: [{ ...ok, sig: signFullSingleSigner(fixture.right, digestFor(stand, fixture.bodies.a, 2, false)) }] }), 'E4'],
        ['counter Hanko over a different nonce', fixture.right,
          batchWith({ counterDisputes: [{ ...ok, sig: signFullSingleSigner(fixture.left, digestFor(stand, fixture.bodies.a, 3, false)) }] }), 'E4'],
      ];
      for (const [label, sender, batch, expected] of cases) {
        expect(verdictName(await submitBatch(stand, sender, batch)), label).to.equal(expected);
      }
      expect((await chainAccount(stand, fixture)).selectedCounter.nonce).to.equal(0n);
    });

    for (const step of COUNTER_SEQUENCE) {
      it(`counter step ${step.label}: batchAddCounterDispute verdict == chain verdict, same selected counter`, async () => {
        const proof = counterBatch(step);
        const before = jsonOf(tsBatch.batch.counterDisputes);
        let ts: string;
        try {
          batchAddCounterDispute(tsBatch, proof);
          const after = jsonOf(tsBatch.batch.counterDisputes);
          ts = after === before ? 'no-op' : 'applied';
        } catch (error) {
          ts = `rejected:${tsCode(error instanceof Error ? error.message : String(error))}`;
        }
        const chain = await submitBatch(stand, fixture.right, batchWith({ counterDisputes: [proof] }));
        console.log(`    [t4-verdict] counter ${step.label}: ts=${ts} chain=${chainOutcome(chain, 'CounterDisputeRegistered')}`);
        if (ts.startsWith('rejected:')) {
          expectRejectionPair(ts.slice('rejected:'.length), chain);
        } else {
          expect(chainOutcome(chain, 'CounterDisputeRegistered'), step.label).to.equal(ts);
        }
        const selected = (await chainAccount(stand, fixture)).selectedCounter;
        const tsSelected = tsBatch.batch.counterDisputes[0]!;
        expect(selected).to.deep.equal({
          nonce: BigInt(tsSelected.counterNonce),
          proposerIsLeft: tsSelected.proposerIsLeft,
          bodyHash: bodyHashOfStruct(tsSelected.counterProofbody),
        });
      });
    }

    it('freeze: disputed status refuses Account txs in TS; chain refuses a validly signed settlement (E6)', async () => {
      expect(canProcessAccountTxForDisputeStatus('disputed')).to.equal(false);
      expect(canProcessAccountTxForDisputeStatus('dispute_preparing')).to.equal(false);
      const nonce = Number((await chainAccount(stand, fixture)).nonce) + 1;
      expect(verdictName(await submitBatch(stand, fixture.left, settlementBatch(nonce)))).to.equal('E6');
    });

    const settlementDiffs = [{ tokenId: TOKEN_ID, leftDiff: -1n, rightDiff: 0n, collateralDiff: 1n, ondeltaDiff: 1n }];
    const settlementBatch = (nonce: number): JBatch => batchWith({ settlements: [{
      leftEntity: fixture.left.entityId,
      rightEntity: fixture.right.entityId,
      diffs: settlementDiffs,
      forgiveDebts: [],
      sig: signFullSingleSigner(fixture.right, createSettlementHashWithNonce(fixture.bodies.initial.account.state, settlementDiffs, [], stand.domain, nonce)),
      nonce,
    }] });

    const selectedFinalization = async (submitNotBeforeTimestamp?: number): Promise<JBatch['disputeFinalizations'][number]> => {
      const selected = (await chainAccount(stand, fixture)).selectedCounter;
      const body = selected.bodyHash === fixture.bodies.a.hash ? fixture.bodies.a : fixture.bodies.b;
      return {
        counterentity: fixture.right.entityId,
        initialNonce: 1,
        finalNonce: Number(selected.nonce),
        proposerIsLeft: selected.proposerIsLeft,
        initialProofbodyHash: fixture.bodies.initial.hash,
        finalProofbody: body.struct,
        starterArguments: '0x',
        otherArguments: '0x',
        sig: '0x',
        startedByLeft: true,
        cooperative: false,
        ...(submitNotBeforeTimestamp === undefined ? {} : { submitNotBeforeTimestamp }),
      };
    };

    it('deadline: selected-counter finalization at T-2 -> TS awaits chain time, chain E2', async () => {
      const starterFinalizeAt = timeout + BigInt(RESPONSE.right);
      const finalization = await selectedFinalization(Number(starterFinalizeAt));
      const gate = classifyFinalizationChainTimeGate(finalization, await chainAccount(stand, fixture), Number(timeout) - 2);
      expect(gate?.failure?.code).to.equal('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME');
      const chain = await submitBatchAt(stand, fixture.left, batchWith({ disputeFinalizations: [finalization] }), timeout - 2n);
      expectRejectionPair('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME', chain);
    });

    it('deadline: fresher counter at T-1 is accepted by both; at T the chain refuses registration (E2)', async () => {
      const atDeadlineMinusOne = { counterNonce: 4, proposerIsLeft: false, body: 'b' as const };
      batchAddCounterDispute(tsBatch, counterBatch(atDeadlineMinusOne));
      const accepted = await submitBatchAt(stand, fixture.right, batchWith({ counterDisputes: [counterBatch(atDeadlineMinusOne)] }), timeout - 1n);
      expect(chainOutcome(accepted, 'CounterDisputeRegistered')).to.equal('applied');
      expect((await chainAccount(stand, fixture)).selectedCounter.nonce).to.equal(4n);
      const late = await submitBatchAt(stand, fixture.right, batchWith({ counterDisputes: [counterBatch({ counterNonce: 5, proposerIsLeft: false, body: 'a' })] }), timeout);
      expect(verdictName(late)).to.equal('E2');
      expect((await chainAccount(stand, fixture)).selectedCounter.nonce).to.equal(4n);
    });

    it('deadline: starter selected-counter finalization at T and T + nonStarterGrace - 1 -> TS awaits chain time, chain E2', async () => {
      const starterFinalizeAt = timeout + BigInt(RESPONSE.right);
      const finalization = await selectedFinalization(Number(starterFinalizeAt));
      for (const probeAt of [timeout, starterFinalizeAt - 1n]) {
        const gate = classifyFinalizationChainTimeGate(finalization, await chainAccount(stand, fixture), Number(probeAt));
        expect(gate?.failure?.code).to.equal('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME');
        const chain = await submitBatchAt(stand, fixture.left, batchWith({ disputeFinalizations: [finalization] }), probeAt);
        expectRejectionPair('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME', chain);
      }
    });

    it('deadline: at T + nonStarterGrace the starter TS gate submits and the chain finalizes the selected counter; payout == deriveDelta(counter state)', async () => {
      const starterFinalizeAt = timeout + BigInt(RESPONSE.right);
      const finalization = await selectedFinalization(Number(starterFinalizeAt));
      expect(classifyFinalizationChainTimeGate(finalization, await chainAccount(stand, fixture), Number(starterFinalizeAt))).to.equal(null);
      const chain = await submitBatchAt(stand, fixture.left, batchWith({ disputeFinalizations: [finalization] }), starterFinalizeAt);
      expect(verdictName(chain)).to.equal('accepted');
      expect(await payoutOf(stand, fixture)).to.deep.equal(tsPayoutOf(fixture, fixture.bodies.b.delta));
      expect(await payoutOf(stand, fixture)).to.not.deep.equal(tsPayoutOf(fixture, fixture.bodies.initial.delta));
      expect((await chainAccount(stand, fixture)).disputeHash).to.equal(ethers.ZeroHash);
    });

    it('post-finality settlement: getNextSettlementNonce(jNonce=chain nonce) is the first nonce the chain accepts; active status unfreezes', async () => {
      expect(canProcessAccountTxForDisputeStatus('active')).to.equal(true);
      const jNonce = Number((await chainAccount(stand, fixture)).nonce);
      const replica = parityAccount(fixture.left, fixture.right, stand.domain, fixture.watchSeed, [fixture.bodies.b.delta], RESPONSE, jNonce);
      const next = getNextSettlementNonce(replica);
      expect(verdictName(await submitBatch(stand, fixture.left, settlementBatch(next - 1)))).to.equal('E2');
      expect(verdictName(await submitBatch(stand, fixture.left, settlementBatch(next)))).to.equal('accepted');
      expect((await chainAccount(stand, fixture)).nonce).to.equal(BigInt(next));
    });

    it('post-finality re-start: getDisputeHankoRequirementError(jNonce=chain nonce) == chain verdict at jNonce and jNonce+1', async () => {
      const jNonce = Number((await chainAccount(stand, fixture)).nonce);
      for (const nonce of [jNonce, jNonce + 1]) {
        const digest = digestFor(stand, fixture.bodies.initial, nonce, false);
        const ts = getDisputeHankoRequirementError(fixture.bodies.initial.hash, undefined, undefined, jNonce, {
          hanko: signFullSingleSigner(fixture.right, digest), nonce, hash: digest, proofBodyHash: fixture.bodies.initial.hash, proposerIsLeft: false,
        });
        const chain = await submitBatch(stand, fixture.left, startBatch(stand, fixture, fixture.right, nonce, false));
        if (ts === undefined) expect(verdictName(chain), `nonce ${nonce}`).to.equal('accepted');
        else expectRejectionPair(tsCode(ts), chain);
      }
    });
  });

  describe('account B: unilateral timeout gate and chain identity', () => {
    let fixture: Fixture;
    let timeout: bigint;
    const finalization = (patch: Partial<JBatch['disputeFinalizations'][number]> = {}): JBatch['disputeFinalizations'][number] => ({
      counterentity: fixture.left.entityId,
      initialNonce: 1,
      finalNonce: 1,
      proposerIsLeft: true,
      initialProofbodyHash: fixture.bodies.initial.hash,
      finalProofbody: fixture.bodies.initial.struct,
      starterArguments: NO_ARGUMENTS,
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: false,
      cooperative: false,
      submitNotBeforeTimestamp: Number(timeout),
      ...patch,
    });

    before(async () => {
      fixture = await setupAccount(stand, 'B');
      expect(verdictName(await submitBatch(stand, fixture.right, startBatch(stand, fixture, fixture.left, 1, true)))).to.equal('accepted');
      timeout = (await chainAccount(stand, fixture)).disputeTimeout;
    });

    // Pinned at T, where the unpatched finalization is accepted (last test), so
    // only the identity guards (Court.sol:624-626) can reject; the time gate cannot.
    // Each case changes exactly one identity field; finalNonce stays at the chain
    // nonce so the unilateral-path guard (Court.sol:717) cannot reject instead.
    it('identity mismatches at T: TS gate throws CHAIN_IDENTITY_MISMATCH, chain rejects with the exact guard code', async () => {
      const account = await chainAccount(stand, fixture);
      const cases: ReadonlyArray<readonly [string, Partial<JBatch['disputeFinalizations'][number]>, string]> = [
        ['wrong initial nonce', { initialNonce: 2 }, 'E2'],
        ['wrong initial body hash', { initialProofbodyHash: fixture.bodies.a.hash }, 'E9'],
        ['wrong startedByLeft', { startedByLeft: true }, 'E9'],
      ];
      for (const [label, patch, chainCode] of cases) {
        const item = finalization(patch);
        let ts = 'returned';
        try {
          classifyFinalizationChainTimeGate(item, account, Number(timeout));
        } catch (error) {
          ts = tsCode(error instanceof Error ? error.message : String(error));
        }
        expect(ts, label).to.equal('DISPUTE_FINALIZATION_CHAIN_IDENTITY_MISMATCH');
        const { submitNotBeforeTimestamp: _runtimeOnly, ...wire } = item;
        const chain = await submitBatchAt(stand, fixture.right, batchWith({ disputeFinalizations: [wire] }), timeout);
        expectRejectionPair(ts, chain);
        expect(verdictName(chain), label).to.equal(chainCode);
      }
    });

    it('starter timeout finalization at T-1: TS awaits chain time, chain E2', async () => {
      const gate = classifyFinalizationChainTimeGate(finalization(), await chainAccount(stand, fixture), Number(timeout) - 1);
      expect(gate?.failure?.code).to.equal('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME');
      expectRejectionPair('DISPUTE_FINALIZATION_AWAITING_CHAIN_TIME',
        await submitBatchAt(stand, fixture.right, batchWith({ disputeFinalizations: [finalization()] }), timeout - 1n));
    });

    it('starter timeout finalization at T: TS submits, chain finalizes; payout == deriveDelta(initial state); timeout path consumes the nonce', async () => {
      expect(classifyFinalizationChainTimeGate(finalization(), await chainAccount(stand, fixture), Number(timeout))).to.equal(null);
      expect(verdictName(await submitBatchAt(stand, fixture.right, batchWith({ disputeFinalizations: [finalization()] }), timeout))).to.equal('accepted');
      expect(await payoutOf(stand, fixture)).to.deep.equal(tsPayoutOf(fixture, fixture.bodies.initial.delta));
      const after = await chainAccount(stand, fixture);
      expect(after.disputeHash).to.equal(ethers.ZeroHash);
      expect(after.nonce > 1n).to.equal(true);
      expect(classifyFinalizationChainTimeGate(finalization(), after, Number(timeout))).to.equal(null);
    });
  });
});
