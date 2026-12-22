import { encodeInt512 } from "../../../protocol/crypto/abi-money";
import { describe, expect, test } from 'bun:test';

import {
  J_BATCH_CONTRACT_LIMITS,
  assertJBatchWithinContractLimits,
  batchAddExternalTokenToReserve,
  batchAddHashLadderRegistration,
  batchAddRevealSecret,
  batchAddReserveToCollateral,
  batchAddReserveToExternal,
  batchAddReserveToReserve,
  batchAddSettlement,
  cloneJBatch,
  createEmptyBatch,
  decodeJBatch,
  encodeJBatch,
  getJBatchContractLimitIssue,
  initJBatch,
} from '../../../jurisdiction/machine/batch';
import { nextBroadcast } from '../../../entity/tx/handlers/j-batch/j-broadcast';

const transformer = `0x${'11'.repeat(20)}`;
const secret = (index: number): string => `0x${index.toString(16).padStart(64, '0')}`;
const leftEntity = `0x${'11'.repeat(32)}`;
const rightEntity = `0x${'22'.repeat(32)}`;
const entityRegistry = `0x${'33'.repeat(20)}`;
const settlementDiff = {
  tokenId: 1,
  leftDiff: -1n,
  rightDiff: 1n,
  collateralDiff: 0n,
  ondeltaDiff: 0n,
};

const proofbody = (bytes: number) => ({
  watchSeed: secret(1), tokenIds: [], offdeltas: [], leftResponseSeconds: 0, rightResponseSeconds: 0,
  transformers: [{ transformerAddress: transformer, encodedBatch: `0x${'11'.repeat(bytes)}`, allowances: [] }],
});

const addSettlement = (
  state: ReturnType<typeof initJBatch>,
  overrides: {
    diffs?: typeof settlementDiff[];
    forgiveness?: Array<{ leftIsDebtor: boolean; tokenId: number; debtIndex: number; createdSeq: bigint }>;
    sig?: string;
    nonce?: number;
    disablePureC2RShortcut?: boolean;
  } = {},
): void => batchAddSettlement(
  state,
  leftEntity,
  rightEntity,
  overrides.diffs ?? [settlementDiff],
  overrides.forgiveness ?? [],
  overrides.sig ?? '0x1234',
  overrides.nonce ?? 7,
  leftEntity,
  overrides.disablePureC2RShortcut ?? true,
);

describe('j-batch contract limits', () => {
  test('mirrors the one-finalization EIP-7825 transaction bound', () => {
    expect(J_BATCH_CONTRACT_LIMITS.maxDisputeFinalizations).toBe(1);
  });

  test('rejects the 33rd hash-ladder item even when it starts a new bundle', () => {
    const state = initJBatch();
    state.batch.hashLadderRegistrations.push(...Array.from(
      { length: J_BATCH_CONTRACT_LIMITS.maxHashLadderRegistrations },
      (_, index) => ({
        counterpartyEntity: secret(3_000 + index),
        targetRole: false,
        fullHash: secret(1_000 + index),
        partialRoot: secret(2_000 + index),
        witness: {
          fillRatio: 1,
          fullSecret: secret(81),
          reveals: [secret(82), secret(83), secret(84), secret(85)] as [string, string, string, string],
        },
      }),
    ));
    const before = cloneJBatch(state.batch);

    expect(() => batchAddHashLadderRegistration(state, {
      counterpartyEntity: secret(3_100),
      fullHash: secret(86),
      partialRoot: secret(87),
      witness: {
        fillRatio: 2,
        fullSecret: secret(88),
        reveals: [secret(88), secret(89), secret(90), secret(91)],
      },
      targetRole: true,
    })).toThrow('J_BATCH_LIMIT_EXCEEDED: hashLadderRegistrations');
    expect(state.batch).toEqual(before);
  });

  test('ABI decode returns plain cloneable canonical data', () => {
    const batch = createEmptyBatch();
    batch.reserveToReserve.push({ receivingEntity: `0x${'ab'.repeat(32)}`, tokenId: 1, amount: 2n });
    const decoded = decodeJBatch(encodeJBatch(batch));

    expect(decoded).toEqual(batch);
    expect(cloneJBatch(decoded)).toEqual(batch);
  });

  test('ABI decode preserves signed response clocks and independent registry evidence', () => {
    const batch = createEmptyBatch();
    const proofbody = {
      watchSeed: secret(91),
      leftResponseSeconds: 3_600,
      rightResponseSeconds: 86_400,
      offdeltas: [encodeInt512(0n)],
      tokenIds: [1n],
      transformers: [],
    };
    batch.disputeFinalizations.push({
      counterentity: rightEntity,
      initialNonce: 7,
      finalNonce: 7,
      proposerIsLeft: false,
      initialProofbodyHash: secret(92),
      finalProofbody: proofbody,
      starterArguments: '0x',
      otherArguments: '0x',
      sig: '0x',
      startedByLeft: true,
      cooperative: false,
    });
    batch.hashLadderRegistrations.push({
      counterpartyEntity: secret(100),
      targetRole: true,
      fullHash: secret(98),
      partialRoot: secret(99),
      witness: {
        fillRatio: 0x1234,
        fullSecret: secret(93),
        reveals: [secret(94), secret(95), secret(96), secret(97)],
      },
    });

    // This is the exact processBatch calldata path used by the RPC watcher and
    // WAL hydration. A stale boundary schema would fail only after Solidity
    // had already committed the transaction, halting the observer.
    const decoded = decodeJBatch(encodeJBatch(batch));
    expect(decoded).toEqual(batch);
    expect(cloneJBatch(decoded)).toEqual(batch);
  });

  test('R2C builder mirrors the aggregate 256-pair contract work bound', () => {
    const state = initJBatch();
    for (let tokenId = 1; tokenId <= 4; tokenId += 1) {
      for (let index = 0; index < 64; index += 1) {
        batchAddReserveToCollateral(
          state,
          leftEntity,
          `0x${(tokenId * 64 + index).toString(16).padStart(64, '0')}`,
          tokenId,
          1n,
        );
      }
    }
    expect(getJBatchContractLimitIssue(state.batch)).toBeNull();

    const before = cloneJBatch(state.batch);
    expect(() => batchAddReserveToCollateral(
      state,
      leftEntity,
      `0x${'ff'.repeat(32)}`,
      5,
      1n,
    )).toThrow('J_BATCH_LIMIT_EXCEEDED: reserveToCollateral.pairs total 257/256');
    expect(state.batch).toEqual(before);
  });

  test('R2C rejects zero value and malformed restored operations before signing', () => {
    const state = initJBatch();
    expect(() => batchAddReserveToCollateral(
      state,
      leftEntity,
      rightEntity,
      1,
      0n,
    )).toThrow('R2C_AMOUNT_MUST_BE_POSITIVE');
    expect(state.batch.reserveToCollateral).toEqual([]);

    const zeroAmount = createEmptyBatch();
    zeroAmount.reserveToCollateral.push({
      tokenId: 1,
      receivingEntity: leftEntity,
      pairs: [{ entity: rightEntity, amount: 0n }],
    });
    expect(getJBatchContractLimitIssue(zeroAmount))
      .toBe('reserveToCollateral[0].pairs amounts must be positive');

    const emptyPairs = createEmptyBatch();
    emptyPairs.reserveToCollateral.push({
      tokenId: 1,
      receivingEntity: leftEntity,
      pairs: [],
    });
    expect(getJBatchContractLimitIssue(emptyPairs))
      .toBe('reserveToCollateral[0].pairs must not be empty');
  });

  test('mirrors Depository MAX_BATCH_SECRET_REVEALS before submission', () => {
    expect(J_BATCH_CONTRACT_LIMITS.maxSecretReveals).toBe(32);
    const batch = createEmptyBatch();
    for (let index = 0; index < J_BATCH_CONTRACT_LIMITS.maxSecretReveals; index += 1) {
      batch.revealSecrets.push({ transformer, secret: secret(index + 1) });
    }

    expect(getJBatchContractLimitIssue(batch)).toBeNull();
    assertJBatchWithinContractLimits(batch, 'revealSecrets max');

    batch.revealSecrets.push({ transformer, secret: secret(999) });

    expect(getJBatchContractLimitIssue(batch)).toBe('revealSecrets 33/32');
    expect(() => assertJBatchWithinContractLimits(batch, 'revealSecrets max')).toThrow(
      'J_BATCH_LIMIT_EXCEEDED: revealSecrets max: revealSecrets 33/32',
    );
  });

  test('a 33rd known secret waits in the draft, and the finalization waits with it', () => {
    // A peer decides how many paid locks stay open. The 33rd reveal used to throw
    // inside the scheduled wake and halt the Hub that was about to collect them.
    const state = initJBatch();
    for (let index = 0; index < 33; index += 1) batchAddRevealSecret(state, transformer, secret(index + 1));
    const exit = {
      counterentity: secret(70), initialNonce: 1, finalNonce: 1, proposerIsLeft: true, initialProofbodyHash: secret(2),
      finalProofbody: proofbody(32), starterArguments: '0x', otherArguments: '0x', sig: '0x', startedByLeft: true,
      cooperative: false as const,
    };
    state.batch.disputeFinalizations.push(exit);

    const first = nextBroadcast(state, 1)!;
    expect(getJBatchContractLimitIssue(first.selected)).toBeNull();
    expect(first.selected.revealSecrets).toEqual(state.batch.revealSecrets.slice(0, 32));
    expect(first.selected.disputeFinalizations).toEqual([]);

    const second = nextBroadcast({ batch: first.draft }, 1)!;
    expect(second.selected.revealSecrets).toEqual(state.batch.revealSecrets.slice(32));
    expect(second.selected.disputeFinalizations).toEqual([]);
    expect(nextBroadcast({ batch: second.draft }, 1)!.selected.disputeFinalizations).toEqual([exit]);
  });

  test('oversized and too many dispute ops leave in several valid batches, oldest first', () => {
    const draft = createEmptyBatch();
    const counter = (index: number, bytes: number) => ({
      counterentity: secret(index), initialNonce: 1, initialProofbodyHash: secret(2), counterNonce: 2,
      proposerIsLeft: true, counterProofbody: proofbody(bytes), sig: '0x',
    });
    draft.counterDisputes = [
      ...Array.from({ length: 7 }, (_, index) => counter(100 + index, 32)),
      counter(107, 150_000), counter(108, 150_000),
    ] as never;
    const sent: number[] = [];
    let rest = draft;
    while (rest.counterDisputes.length > 0) {
      const { selected, draft: remainder } = nextBroadcast({ batch: rest }, 1)!;
      expect(getJBatchContractLimitIssue(selected)).toBeNull();
      encodeJBatch(selected);
      sent.push(selected.counterDisputes.length);
      expect([...selected.counterDisputes, ...remainder.counterDisputes]).toEqual(rest.counterDisputes);
      rest = remainder;
    }
    expect(sent).toEqual([8, 1]);
    draft.counterDisputes = [counter(107, 150_000), counter(108, 150_000)] as never;
    expect(nextBroadcast({ batch: draft }, 1)!.selected.counterDisputes).toHaveLength(1);
  });

  test("queued dispute work never takes the room of the Hub's own operations", () => {
    const state = initJBatch();
    state.batch.disputeFinalizations = Array.from({ length: 60 }, (_, index) => ({ counterentity: secret(index) })) as never;
    addSettlement(state);
    expect(state.batch.settlements).toHaveLength(1);
  });

  test('exact signed settlement retry is an idempotent no-op', () => {
    const state = initJBatch();
    addSettlement(state);
    const before = cloneJBatch(state.batch);

    addSettlement(state);

    expect(state.batch).toEqual(before);
  });

  test('same-pair settlement conflict never mutates the already signed operation', () => {
    for (const conflicting of [
      { diffs: [{ ...settlementDiff, leftDiff: -2n, rightDiff: 2n }] },
      { sig: '0x5678' },
      { nonce: 8 },
    ]) {
      const state = initJBatch();
      addSettlement(state);
      const before = cloneJBatch(state.batch);

      expect(() => addSettlement(state, conflicting)).toThrow('J_BATCH_SETTLEMENT_CONFLICT');
      expect(state.batch).toEqual(before);
    }

    const makeForgiveness = (index: number) => ({
      leftIsDebtor: true,
      tokenId: index + 1,
      debtIndex: 0,
      createdSeq: 1n,
    });
    const forgivenessState = initJBatch();
    addSettlement(forgivenessState, { diffs: [], forgiveness: [makeForgiveness(0)] });
    const beforeForgivenessConflict = cloneJBatch(forgivenessState.batch);
    expect(() => addSettlement(forgivenessState, { diffs: [], forgiveness: [makeForgiveness(1)] }))
      .toThrow('J_BATCH_SETTLEMENT_CONFLICT');
    expect(forgivenessState.batch).toEqual(beforeForgivenessConflict);
  });

  test('pure C2R settlement shortcut has the same exact-retry and conflict semantics', () => {
    const c2rDiff = [{
      tokenId: 1,
      leftDiff: 5n,
      rightDiff: 0n,
      collateralDiff: -5n,
      ondeltaDiff: -5n,
    }];
    const state = initJBatch();
    addSettlement(state, { diffs: c2rDiff, disablePureC2RShortcut: false });
    const before = cloneJBatch(state.batch);

    addSettlement(state, { diffs: c2rDiff, disablePureC2RShortcut: false });
    expect(state.batch).toEqual(before);

    expect(() => addSettlement(state, {
      diffs: [{ ...c2rDiff[0]!, leftDiff: 6n, collateralDiff: -6n, ondeltaDiff: -6n }],
      disablePureC2RShortcut: false,
    })).toThrow('J_BATCH_SETTLEMENT_CONFLICT');
    expect(state.batch).toEqual(before);
  });

  test('builder and restored-batch audit enforce at most 32 forgiveness entries', () => {
    const makeForgiveness = (index: number) => ({
      leftIsDebtor: true,
      tokenId: index + 1,
      debtIndex: 0,
      createdSeq: 1n,
    });
    const maxForgives = Array.from(
      { length: J_BATCH_CONTRACT_LIMITS.maxSettlementForgivenessIds },
      (_, index) => makeForgiveness(index),
    );
    const state = initJBatch();
    addSettlement(state, { diffs: [], forgiveness: maxForgives });
    expect(state.batch.settlements[0]?.forgiveDebts).toEqual(maxForgives);

    const before = cloneJBatch(state.batch);
    const tooMany = [...maxForgives, makeForgiveness(32)];
    const oversizedState = initJBatch();
    expect(() => addSettlement(oversizedState, { diffs: [], forgiveness: tooMany }))
      .toThrow('J_BATCH_LIMIT_EXCEEDED: settlement.forgiveDebts 33/32');
    expect(oversizedState.batch.settlements).toHaveLength(0);

    const restored = cloneJBatch(before);
    restored.settlements[0]!.forgiveDebts.push(makeForgiveness(32));
    expect(getJBatchContractLimitIssue(restored))
      .toBe('settlements[0].forgiveDebts 33/32');
    expect(() => assertJBatchWithinContractLimits(restored, 'restored batch'))
      .toThrow(
        'J_BATCH_LIMIT_EXCEEDED: restored batch: settlements[0].forgiveDebts 33/32',
      );
  });

  test('a movement the Depository refuses never enters the draft', () => {
    const zero = `0x${'00'.repeat(32)}`;
    const cases: Array<[string, (state: ReturnType<typeof initJBatch>) => void]> = [
      ['R2R_TOKEN_OR_AMOUNT_INVALID', state => batchAddReserveToReserve(state, rightEntity, 1, 0n)],
      ['R2R_RECEIVING_ENTITY_INVALID', state => batchAddReserveToReserve(state, '0x22', 1, 1n)],
      ['R2R_RECEIVING_ENTITY_ZERO', state => batchAddReserveToReserve(state, zero, 1, 1n)],
      ['R2E_TOKEN_OR_AMOUNT_INVALID', state => batchAddReserveToExternal(state, rightEntity, 1, -1n)],
      ['R2E_RECEIVING_ENTITY_INVALID', state => batchAddReserveToExternal(state, 'nobody', 1, 1n)],
      ['R2E_RECEIVING_ADDRESS_INVALID', state => batchAddReserveToExternal(state, `0x01${'00'.repeat(31)}`, 1, 1n)],
      ['R2E_RECEIVING_ADDRESS_INVALID', state => batchAddReserveToExternal(state, zero, 1, 1n)],
      ['E2R_ERC721_AMOUNT_NOT_ONE', state => batchAddExternalTokenToReserve(state, leftEntity, transformer, 2n, 1, 7n)],
    ];
    for (const [reason, add] of cases) {
      const state = initJBatch();
      expect(() => add(state)).toThrow(reason);
      expect(state).toEqual(initJBatch());
    }
  });
});
