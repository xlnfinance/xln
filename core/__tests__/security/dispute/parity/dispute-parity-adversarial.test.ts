/**
 * Pure-TS adversarial properties behind the TS == Solidity dispute harness.
 *
 * The EVM suites (jurisdictions/test/dispute/differential/*) judge TS against
 * compiled contracts on concrete vectors. This file sweeps the same neutral
 * vectors (parity-vectors.ts) and the full small input space of the TS
 * decision functions for properties that must hold whatever the chain says:
 * perspective symmetry, collateral conservation, digest domain separation,
 * counter-selection monotonicity, finality nonce floors and the trading freeze.
 * No expected value re-implements a TS helper; each assertion relates outputs
 * of production functions to each other or to their own inputs.
 */
import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { deriveDelta } from '../../../../account/utils';
import { canProcessAccountTxForDisputeStatus } from '../../../../account/consensus/dispute/policy';
import { getDisputeHankoRequirementError } from '../../../../account/consensus/dispute/hanko';
import { AccountNonceExhaustedError, getNextSettlementNonce } from '../../../../protocol/settlement/operations';
import { buildAccountProofBody, createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { batchAddCounterDispute, initJBatch, type JBatch } from '../../../../jurisdiction/machine/batch';
import { computeAccountKey } from '../../../../jurisdiction/adapter/events/contract-codec';
import { safeStringify } from '../../../../protocol/serialization';
import { createEmptyAccountJClaimAccumulator } from '../../../../account/j-claims/j-claim-accumulator';
import type { AccountReplica, Delta } from '../../../../types/account';
import { COUNTER_SEQUENCE, DELTA_VECTORS } from './parity-vectors';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const WATCH_SEED = `0x${'d4'.repeat(32)}`;
const DOMAIN = { chainId: 31337, depositoryAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3' } as const;
const TRANSFORMER = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';
const BODY_HASH = ethers.keccak256(ethers.toUtf8Bytes('xln:t4-parity:core-body'));

const delta = (patch: Partial<Delta>): Delta => ({
  tokenId: 1,
  collateral: 0n,
  ondelta: 0n,
  offdelta: 0n,
  leftCreditLimit: 0n,
  rightCreditLimit: 0n,
  leftAllowance: 0n,
  rightAllowance: 0n,
  leftHold: 0n,
  rightHold: 0n,
  ...patch,
});

const account = (deltas: readonly Delta[], cursors: Partial<AccountReplica> = {}, jNonce = 0): AccountReplica => ({
  state: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    domain: DOMAIN,
    watchSeed: WATCH_SEED,
    deltas: new Map(deltas.map(item => [item.tokenId, item])),
    locks: new Map(),
    swapOffers: new Map(),
    requestedRebalance: new Map(),
    requestedRebalanceFeeState: new Map(),
    leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
    rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: 40, rightResponseSeconds: 60 },
    jNonce,
  },
  status: 'active',
  mempool: [],
  currentHeight: 0,
  pendingSignatures: [],
  rollbackCount: 0,
  proofHeader: { fromEntity: LEFT, toEntity: RIGHT, nextProofNonce: 0 },
  proofBody: { tokenIds: [], deltas: [] },
  pendingWithdrawals: new Map(),
  ...cursors,
} as unknown as AccountReplica);

describe('T4 parity (pure TS): deriveDelta perspective and payout conservation', () => {
  for (const vector of DELTA_VECTORS) {
    test(vector.label, () => {
      const d = delta({
        collateral: vector.collateral,
        ondelta: vector.ondelta,
        offdelta: vector.offdelta,
        leftCreditLimit: vector.leftCreditLimit,
        rightCreditLimit: vector.rightCreditLimit,
      });
      const left = deriveDelta(d, true);
      const right = deriveDelta(d, false);
      // One account, two views: what one side owns outbound the other sees inbound.
      expect([left.outCollateral, left.inCollateral, left.inOwnCredit, left.outPeerCredit, left.ownCreditLimit])
        .toEqual([right.inCollateral, right.outCollateral, right.outPeerCredit, right.inOwnCredit, right.peerCreditLimit]);
      // Dispute payout (reserve credit) exhausts collateral exactly: the chain zeroes _collaterals.
      expect(left.outCollateral + right.outCollateral).toBe(d.collateral);
      expect(left.outCollateral >= 0n && right.outCollateral >= 0n).toBe(true);
      // Debt (inOwnCredit) is booked against at most one side.
      expect(left.inOwnCredit === 0n || right.inOwnCredit === 0n).toBe(true);
    });
  }
});

describe('T4 parity (pure TS): dispute digest domain separation', () => {
  test('every signed field moves the digest; account key is orientation-free', () => {
    const state = { leftEntity: LEFT, rightEntity: RIGHT, watchSeed: WATCH_SEED };
    const base = createDisputeProofHashWithNonce(state, BODY_HASH, DOMAIN, 1, true);
    const variants: Record<string, string> = {
      chainId: createDisputeProofHashWithNonce(state, BODY_HASH, { ...DOMAIN, chainId: DOMAIN.chainId + 1 }, 1, true),
      depository: createDisputeProofHashWithNonce(state, BODY_HASH, { ...DOMAIN, depositoryAddress: TRANSFORMER }, 1, true),
      nonce: createDisputeProofHashWithNonce(state, BODY_HASH, DOMAIN, 2, true),
      proposerIsLeft: createDisputeProofHashWithNonce(state, BODY_HASH, DOMAIN, 1, false),
      proofBody: createDisputeProofHashWithNonce(state, ethers.ZeroHash.replace(/0$/, '1'), DOMAIN, 1, true),
      watchSeed: createDisputeProofHashWithNonce({ ...state, watchSeed: `0x${'d5'.repeat(32)}` }, BODY_HASH, DOMAIN, 1, true),
      otherAccount: createDisputeProofHashWithNonce({ ...state, rightEntity: `0x${'33'.repeat(32)}` }, BODY_HASH, DOMAIN, 1, true),
    };
    const all = [base, ...Object.values(variants)];
    expect(new Set(all).size).toBe(all.length);
    expect(computeAccountKey(LEFT, RIGHT)).toBe(computeAccountKey(RIGHT, LEFT));
  });
});

describe('T4 parity (pure TS): counter-dispute selection is monotone', () => {
  const bodies = {
    a: buildAccountProofBody(account([delta({ collateral: 1_000n, ondelta: 300n, offdelta: 200n })]), TRANSFORMER),
    b: buildAccountProofBody(account([delta({ collateral: 1_000n, ondelta: 300n, offdelta: -100n })]), TRANSFORMER),
  };
  const initialHash = ethers.keccak256(ethers.toUtf8Bytes('xln:t4-parity:core-initial'));
  type Candidate = Readonly<{ counterNonce: number; proposerIsLeft: boolean; body: 'a' | 'b'; bindsInitial?: false }>;
  const proof = (step: Candidate): JBatch['counterDisputes'][number] => ({
    counterentity: LEFT,
    initialNonce: 1,
    initialProofbodyHash: step.bindsInitial === false ? BODY_HASH : initialHash,
    counterNonce: step.counterNonce,
    proposerIsLeft: step.proposerIsLeft,
    counterProofbody: bodies[step.body].proofBodyStruct,
    sig: '0x',
  });
  const rank = (item: JBatch['counterDisputes'][number]): number => item.counterNonce * 2 + (item.proposerIsLeft ? 1 : 0);
  const space: Candidate[] = [];
  for (const counterNonce of [1, 2, 3]) {
    for (const proposerIsLeft of [false, true]) {
      for (const body of ['a', 'b'] as const) space.push({ counterNonce, proposerIsLeft, body });
    }
  }

  test(`all ${space.length}x${space.length} ordered pairs: rank never drops, rejects leave the batch untouched`, () => {
    let rejected = 0;
    for (const first of space) {
      for (const second of space) {
        const state = initJBatch();
        batchAddCounterDispute(state, proof(first));
        const before = safeStringify(state.batch.counterDisputes);
        let threw = false;
        try {
          batchAddCounterDispute(state, proof(second));
        } catch {
          threw = true;
          rejected += 1;
        }
        const after = safeStringify(state.batch.counterDisputes);
        const selected = state.batch.counterDisputes[0]!;
        expect(state.batch.counterDisputes.length).toBe(1);
        expect(rank(selected)).toBeGreaterThanOrEqual(rank(proof(first)));
        if (threw) expect(after).toBe(before);
        // A strictly fresher candidate (higher nonce, or LEFT over RIGHT at equal nonce) always wins.
        if (rank(proof(second)) > rank(proof(first))) expect(rank(selected)).toBe(rank(proof(second)));
        // Exact replay is idempotent.
        if (first === second) expect([threw, after]).toEqual([false, before]);
      }
    }
    expect(rejected).toBeGreaterThan(0);
  });

  test('a counter naming a different initial proof is always rejected once one is selected', () => {
    for (const first of space) {
      for (const second of space) {
        const state = initJBatch();
        batchAddCounterDispute(state, proof(first));
        expect(() => batchAddCounterDispute(state, proof({ ...second, bindsInitial: false })))
          .toThrow('J_COUNTER_DISPUTE_INITIAL_BINDING_CONFLICT');
      }
    }
  });

  test('COUNTER_SEQUENCE replays in pure TS with the same selected tuple the EVM suite observed on chain', () => {
    const state = initJBatch();
    for (const step of COUNTER_SEQUENCE) {
      try {
        batchAddCounterDispute(state, proof(step));
      } catch {
        // Rejections are asserted against the chain in DisputeLifecycleParity.test.ts.
      }
    }
    const selected = state.batch.counterDisputes[0]!;
    // Last step is fresher-right-n3: nonce 3 from RIGHT outranks LEFT at nonce 2.
    const last = COUNTER_SEQUENCE[COUNTER_SEQUENCE.length - 1]!;
    expect([selected.counterNonce, selected.proposerIsLeft]).toEqual([last.counterNonce, last.proposerIsLeft]);
  });
});

describe('T4 parity (pure TS): finality nonce floor and trading freeze', () => {
  const validated = (nonce: number) => ({ hanko: '0x', nonce, hash: ethers.ZeroHash, proofBodyHash: BODY_HASH, proposerIsLeft: true });

  test('a dispute witness at or below the finalized jNonce is stale; the next nonce is not', () => {
    for (const jNonce of [0, 1, 7, 2 ** 40]) {
      for (const nonce of [jNonce - 1, jNonce].filter(n => n >= 0)) {
        expect(getDisputeHankoRequirementError(BODY_HASH, undefined, undefined, jNonce, validated(nonce)))
          .toStartWith('DISPUTE_HANKO_NONCE_ALREADY_FINALIZED');
      }
      expect(getDisputeHankoRequirementError(BODY_HASH, undefined, undefined, jNonce, validated(jNonce + 1))).toBeUndefined();
    }
  });

  test('a witness below the stored counterparty nonce regresses; equal nonce with another body is reuse', () => {
    expect(getDisputeHankoRequirementError(BODY_HASH, BODY_HASH, 5, 0, validated(4))).toStartWith('DISPUTE_HANKO_NONCE_REGRESSION');
    expect(getDisputeHankoRequirementError(BODY_HASH, ethers.ZeroHash, 5, 0, validated(5))).toStartWith('DISPUTE_HANKO_NONCE_REUSE');
  });

  test('next settlement nonce is strictly above every nonce either side has signed or the chain consumed', () => {
    const cursors = [0, 1, 2, 9, 2 ** 40];
    for (const jNonce of cursors) {
      for (const own of cursors) {
        for (const peer of cursors) {
          const next = getNextSettlementNonce(account([], {
            currentDisputeProofNonce: own,
            counterpartyDisputeProofNonce: peer,
          } as Partial<AccountReplica>, jNonce));
          expect(next).toBeGreaterThan(Math.max(jNonce, own, peer));
        }
      }
    }
  });

  test('a peer witness at MAX_SAFE_INTEGER - 1 exhausts the Account cursor instead of wrapping', () => {
    expect(() => getNextSettlementNonce(account([], {
      counterpartyDisputeProofNonce: Number.MAX_SAFE_INTEGER - 1,
    } as Partial<AccountReplica>))).toThrow(AccountNonceExhaustedError);
  });

  test('every non-active Account status freezes bilateral account txs', () => {
    const statuses: readonly AccountReplica['status'][] = ['active', 'dispute_preparing', 'disputed'];
    expect(statuses.map(status => [status, canProcessAccountTxForDisputeStatus(status)])).toEqual([
      ['active', true],
      ['dispute_preparing', false],
      ['disputed', false],
    ]);
  });
});
