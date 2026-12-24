import { expect, test } from 'bun:test';
import { assertRuntimeOutputAuthorization, hashSelfContinuationTx } from '../../../entity/auth/authorization';
import { materializeSeatOutputs } from '../../../entity/consensus/output/publication';
import { MalformedEntityFrameInputError } from '../../../entity/tx/processing/invariant-errors';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../types/entity-tx';
import { addr, entity, jref, makeJurisdiction, makeState } from '../../helpers/cross-j';

const users = [entity('11'), entity('22'), entity('33'), entity('44')] as const;
const signers = [addr('11'), addr('22'), addr('33'), addr('44')] as const;
const sourceJ = makeJurisdiction('source', 31337, 'a1', 'a2');
const targetJ = makeJurisdiction('target', 31338, 'b1', 'b2');
const route: CrossJurisdictionSwapRoute = {
  orderId: 'counterproof-authority',
  source: { entityId: users[0], counterpartyEntityId: users[1], jurisdiction: jref(sourceJ), tokenId: 1, amount: 10n },
  target: { entityId: users[2], counterpartyEntityId: users[3], jurisdiction: jref(targetJ), tokenId: 1, amount: 20n },
  sourceSignerId: signers[0], sourceHubSignerId: signers[1], targetHubSignerId: signers[2], targetSignerId: signers[3],
  status: 'resting', createdAt: 1, updatedAt: 1,
};

// Each observer may notify only its same-role sibling on the other leg,
// binding the observed counterparty to its own Account, never a caller's claim.
for (const [source, target, observed] of [[0, 3, 1], [1, 2, 0], [3, 0, 2], [2, 1, 3]] as const) {
  test(`crossJurisdictionForceSiblingDispute binds observer ${source} to sibling ${target}`, () => {
    const state = makeState(users[target], signers[target], target < 2 ? sourceJ : targetJ);
    state.crossJurisdictionSwaps!.set(route.orderId, route);
    const tx: EntityTx = { type: 'crossJurisdictionForceSiblingDispute', data: {
      routeId: route.orderId, observedCounterpartyEntityId: users[observed],
    } };
    const check = (sender: string, signer: string, nested: EntityTx) =>
      assertRuntimeOutputAuthorization(sender, signer, users[target], [nested], state);
    expect(() => check(users[source], signers[source], tx)).not.toThrow();
    expect(() => check(users[source], addr('ff'), tx)).toThrow('SOURCE_SIGNER_MISMATCH');
    expect(() => check(users[observed], signers[observed], tx)).toThrow('SEMANTIC_TARGET_MISMATCH');
    expect(() => check(users[source], signers[source], { ...tx,
      data: { ...tx.data, observedCounterpartyEntityId: users[target] },
    })).toThrow('SIBLING_DISPUTE_OBSERVED_MISMATCH');
  });
}

test('in a shared board the seat that the order names sends its messages, and every seat keeps the next work', () => {
  const [leader, director] = [addr('55'), signers[3]];
  const state = makeState(users[3], director, targetJ);
  state.config = { ...state.config, validators: [leader, director], shares: { [leader]: 1n, [director]: 1n } };
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const answer: EntityTx = { type: 'crossJurisdictionForceSiblingDispute', data: {
    routeId: route.orderId, observedCounterpartyEntityId: users[2],
  } };
  const work: EntityTx = { type: 'j_broadcast', data: {} };
  const sentBy = (seat: string) => materializeSeatOutputs([
    { entityId: users[0], signerId: signers[0], entityTxs: [answer] },
    { entityId: users[3], signerId: leader, entityTxs: [work] },
  ], state, seat, leader);
  const output = (entityId: string, signerId: string, sourceSignerId: string, tx: EntityTx) => ({
    entityId, signerId, entityTxs: [{ type: 'runtimeOutput', data: {
      protocol: 'cross-j', sourceEntityId: users[3], sourceSignerId, targetEntityId: entityId, entityTxs: [tx],
    } }],
  });
  expect(sentBy(leader)).toEqual([output(users[3], leader, leader, work)]);
  expect(sentBy(director)).toEqual([
    output(users[0], signers[0], director, answer),
    output(users[3], director, leader, work),
  ]);
  expect(sentBy(addr('66'))).toEqual([]);
});

test('a sibling output that fails its route binding rejects that tx; a self continuation stays fatal', () => {
  // Any peer with a verified profile route can address a hub with a
  // runtimeOutput. An unknown or already retired order used to throw a
  // plain RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN and halt the receiving Runtime.
  const state = makeState(users[1], signers[1], sourceJ);
  state.crossJurisdictionSwaps!.set(route.orderId, route);
  const notice: EntityTx = { type: 'crossJurisdictionFillNotice', data: {
    orderId: 'retired-or-unknown', filledRatio: 1,
  } } as unknown as EntityTx;
  const rejectOf = (run: () => void): MalformedEntityFrameInputError => {
    try {
      run();
    } catch (error) {
      if (error instanceof MalformedEntityFrameInputError) return error;
      throw error;
    }
    throw new Error('TEST_EXPECTED_RUNTIME_OUTPUT_REJECT');
  };
  const unknown = rejectOf(() => assertRuntimeOutputAuthorization(users[2], signers[2], users[1], [notice], state));
  expect(unknown.disposition).toBe('reject');
  expect(unknown.txType).toBe('runtimeOutput');
  expect(unknown.rejection).toBe(`RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN:crossJurisdictionFillNotice:${users[2]}:${users[1]}`);

  const clear: EntityTx = { type: 'requestCrossJurisdictionClear', data: {
    orderId: 'retired-or-unknown',
  } };
  let selfError: unknown;
  try {
    assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [clear], state);
  } catch (error) {
    selfError = error;
  }
  expect(selfError).toBeInstanceOf(Error);
  expect(selfError).not.toBeInstanceOf(FailureDispositionError);
  expect((selfError as Error).message).toContain('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:requestCrossJurisdictionClear');
});

test('B3: self-continuations require prior certified EntityState commitment and resist forgery/replay', () => {
  const state = makeState(users[1], signers[1], sourceJ);
  const broadcastTx: EntityTx = { type: 'j_broadcast', data: {} };
  const abortTx: EntityTx = {
    type: 'j_abort_sent_batch',
    data: { batchHash: `0x${'aa'.repeat(32)}`, reason: 'forged-minority-abort' },
  } as unknown as EntityTx;

  // Adversarial counterexample: board signer without a committed continuation cannot inject j_broadcast or j_abort_sent_batch.
  expect(() => assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [broadcastTx], state))
    .toThrow('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:j_broadcast');
  expect(() => assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [abortTx], state))
    .toThrow('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:j_abort_sent_batch');

  // Committing one slot authorizes exactly one delivery of those exact bytes, not two and not mutated bytes.
  const committedHash = hashSelfContinuationTx(broadcastTx);
  state.pendingSelfContinuations = new Map([[committedHash, 1]]);
  expect(() => assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [broadcastTx], state))
    .not.toThrow();
  expect(() => assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [broadcastTx, broadcastTx], state))
    .toThrow('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:j_broadcast');
  expect(() => assertRuntimeOutputAuthorization(users[1], signers[1], users[1], [abortTx], state))
    .toThrow('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:j_abort_sent_batch');
});
