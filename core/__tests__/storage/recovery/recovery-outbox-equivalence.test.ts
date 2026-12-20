import { sha256 } from '@noble/hashes/sha2.js';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { toRuntimeOutputsDigest } from '../../../protocol/hashes';
import { createEmptyEnv } from '../../../runtime';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { localOutputIncludedIn, retireAppliedLocalOutputs } from '../../../runtime/delivery/local-outbox';
import { buildPendingNetworkOutputs } from '../../../runtime/delivery/pending';
import {
  addReplica, addr, entity, installJurisdictions, makeAccount, makeJurisdiction,
  makeState, openWritableEntityAccounts, registerTestSigner,
} from '../../helpers/cross-j';
import { prepareLocallyAuthoredEntityTxs } from '../../../entity/command';
import { generateLazyEntityId } from '../../../entity/factory';
import { applyEntityInput } from '../../../entity/consensus';
import { accountInputProposal } from '../../../account/consensus/flush';
import { verifyHankoForHash } from '../../../hanko/signing';
import type { EntityInput } from '../../../entity/types';
import type { EntityTx } from '../../../types/entity-tx';
import { describe, expect, test } from 'bun:test';

import {
  assertRecoveryOutboxMatches,
  collectCurrentOutputSignerHints,
  selectRetainedRecoveryOutbox,
} from '../../../node/storage/recovery/journal/verification';
import { prepareRuntimeOutputRows } from '../../../node/storage/wal/outbox-payload';
import type { RoutedEntityInput } from '../../../runtime/types';

const output = (targetByte: string): RoutedEntityInput => ({
  runtimeId: `0x${targetByte.repeat(20)}`,
  entityId: `0x${targetByte.repeat(32)}`,
  signerId: `0x${'33'.repeat(20)}`,
  sourceRuntimeFrame: { height: 7, timestamp: 9_000 },
  entityTxs: [],
});

test('WAL outbox and each body match portable SHA-256 for ordered, repeated and empty rows', () => {
  const word = (n: number) => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, n);
    return bytes;
  };
  for (const rows of [[], [output('1a')], [output('1b'), output('1a'), output('1b')]]) {
    const { commitment, index } = prepareRuntimeOutputRows(7, rows);
    const expected = sha256.create().update(new TextEncoder().encode('xln.runtime.outbox.v1'));
    expected.update(word(rows.length));
    for (const [i, row] of rows.entries()) {
      const bytes = encodeBuffer(row, { omitSymbolKeys: true });
      expect(index.refs[i]?.hash).toEqual(Buffer.from(sha256(bytes)));
      expected.update(word(bytes.length)).update(bytes);
    }
    expect(commitment.digest).toBe(toRuntimeOutputsDigest('0x' + Buffer.from(expected.digest()).toString('hex')));
  }
});

test('recovery replay requires the exact ordered committed outbox bytes', () => {
  const expected = [output('1a'), output('1b')];
  const commitment = prepareRuntimeOutputRows(7, expected).commitment;
  const actual = assertRecoveryOutboxMatches(expected, structuredClone(expected), commitment, 7);
  expect(actual).toEqual(commitment);
  expect(actual).not.toBe(commitment);
  expect(() => assertRecoveryOutboxMatches(expected, [...expected].reverse(), commitment, 7))
    .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH:height=7');
  expect(() => assertRecoveryOutboxMatches(expected, [output('1c'), expected[1]!], commitment, 7))
    .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH:height=7');
});

test('an outbox mismatch reports commitments and the first differing index, never the outputs', () => {
  // The message embedded both full output lists; a Hub frame holds up to
  // 10_000 outputs, so one divergence wrote megabytes of WAL payload to logs.
  const sentinel = 'outbox-diagnostic-payload-sentinel';
  const expected = [output('1a'), { ...output('1b'), signerId: sentinel }];
  const commitment = prepareRuntimeOutputRows(7, expected).commitment;
  let message = '';
  try {
    assertRecoveryOutboxMatches(expected, [expected[0]!, output('1c')], commitment, 7);
  } catch (error) {
    message = String((error as Error).message);
  }
  expect(message).toStartWith('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH:height=7:');
  expect(message).toContain('"firstDifferentIndex":1');
  expect(message).not.toContain(sentinel);
});

test('deferred frame N output survives unrelated N+1 and retires independently in N+2', () => {
  const first = output('1a');
  const second = output('1b');
  const previous = [first, second];
  const next = selectRetainedRecoveryOutbox(previous, structuredClone(previous), 8);
  expect(next).toEqual(previous);
  expect(next[0]).toBe(first);
  const commitment = prepareRuntimeOutputRows(8, next).commitment;
  expect(() => assertRecoveryOutboxMatches(previous, next, commitment, 8)).not.toThrow();
  expect(selectRetainedRecoveryOutbox(next, [second], 9)).toEqual([second]);
  expect(selectRetainedRecoveryOutbox([second], [], 10)).toEqual([]);
});

const proposal = (target: string, height: number, signature = 'cc'): RoutedEntityInput => {
  const row = output(target);
  const fromEntityId = `0x${'ab'.repeat(32)}`;
  const { state, currentFrame } = makeAccount(fromEntityId, row.entityId);
  return {
    ...row, sourceRuntimeFrame: { height, timestamp: 9_000 + height },
    entityTxs: [{ type: 'accountInput', data: {
      kind: 'ack_frame', fromEntityId, toEntityId: row.entityId,
      domain: state.domain, disputeConfig: state.disputeConfig,
      proposal: {
        frame: { ...currentFrame, height: 1, prevFrameHash: `0x${'00'.repeat(32)}`, stateHash: `0x${'11'.repeat(32)}` },
        frameHanko: `0x${signature.repeat(65)}`,
      },
    } }],
  };
};

test('a proposal reissued before a retained row must merge in its original slot from prior evidence', () => {
  const old = proposal('1b', 7);
  const previous = [output('1a'), old, output('1c')];
  const live = buildPendingNetworkOutputs([...previous, proposal('1b', 8)]);
  const commitment = prepareRuntimeOutputRows(8, live).commitment;
  const selected = selectRetainedRecoveryOutbox(previous, live, 8);
  expect(selected[1]).toBe(old);
  const replay = buildPendingNetworkOutputs([...selected, proposal('1b', 8)]);
  assertRecoveryOutboxMatches(live, replay, commitment, 8);
  for (const issued of [[], [proposal('1b', 8, 'dd')], [proposal('1d', 8)]]) {
    const divergent = buildPendingNetworkOutputs([...selected, ...issued]);
    expect(() => assertRecoveryOutboxMatches(live, divergent, commitment, 8))
      .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH');
  }
});

// Synthetic incident shapes. No historical WAL contents are assumed.
const signedReissue = async (height: number, count: number, index: number) => {
  const env = createEmptyEnv('signed-outbox-reissue');
  env.state.height = height - 1;
  env.state.timestamp = 1_000;
  const chainId = 31_337;
  const jurisdiction = makeJurisdiction('OutboxReissue', chainId, '91', '92');
  installJurisdictions(env, jurisdiction);
  const signerId = registerTestSigner(env, 'signed-outbox-reissue');
  const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
  const state = makeState(entityId, signerId, jurisdiction);
  state.profile.isHub = true;
  const accounts = openWritableEntityAccounts(state);
  const peers = Array.from({ length: count }, (_, i) => entity((24 + i).toString(16)));
  const domain = { chainId, depositoryAddress: jurisdiction.depositoryAddress };
  for (const peer of peers) accounts.set(peer, makeAccount(entityId, peer, domain));
  state.accounts = accounts.sealCandidate();
  addReplica(env, state, signerId);

  const commit = async (entityTxs: EntityTx[]): Promise<RoutedEntityInput[]> => {
    const key = `${entityId}:${signerId}`;
    const source = env.state.eReplicas.get(key)!;
    const { timestamp } = env.state;
    const result = await applyEntityInput(env, source, { entityId, signerId, entityTxs });
    expect(result.outcome.kind).toBe('committed');
    env.state.eReplicas.set(key, result.workingReplica);
    const proposals = result.outputs.filter(row => row.entityTxs?.[0]?.type === 'accountInput');
    for (const row of proposals) {
      const tx = row.entityTxs?.[0];
      const issued = tx?.type === 'accountInput' && accountInputProposal(tx.data);
      if (!issued || !issued.frameHanko) throw new Error('Expected a signed Account proposal');
      const proof = await verifyHankoForHash(issued.frameHanko, issued.frame.stateHash, entityId, env, { allowPreviousBoard: false });
      expect(proof.valid).toBe(true);
    }
    return proposals.map(row => ({
      ...row, runtimeId: addr('a8'), signerId: addr('45'), sourceRuntimeFrame: { height: env.state.height, timestamp },
    }));
  };
  const prior = await commit(prepareLocallyAuthoredEntityTxs(env, state, signerId, peers.map(counterpartyEntityId => ({
    type: 'extendCredit', data: { counterpartyEntityId, tokenId: 1, amount: 25n },
  }))));
  expect(prior).toHaveLength(count);
  env.state.height = height;
  env.state.timestamp++;
  const issued = await commit([{
    type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: signerId, counterparties: [prior[index]!.entityId] },
  }]);
  expect(issued).toHaveLength(1);
  return { prior, issued };
};

for (const [height, count, index] of [[212, 21, 5], [221, 12, 7]] as const) {
  test(`signed outbox replay at height ${height} keeps row ${index} of ${count} in place`, async () => {
    const live = await signedReissue(height, count, index);
    const recorded = buildPendingNetworkOutputs([...live.prior, ...live.issued]);
    expect(recorded).toHaveLength(count);
    expect(recorded[index]?.sourceRuntimeFrame?.height).toBe(height);
    const { commitment, rows } = prepareRuntimeOutputRows(height, recorded);
    const { prior, issued } = await signedReissue(height, count, index);
    // Dropping the prior slot and appending the retry preserves the count but changes the digest.
    const misplaced = buildPendingNetworkOutputs([...prior.filter((_, i) => i !== index), ...issued]);
    expect(misplaced).toHaveLength(count);
    expect(() => assertRecoveryOutboxMatches(recorded, misplaced, commitment, height)).toThrow(
      new RegExp(`RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH:height=${height}:.*"firstDifferentIndex":${index}[,}]`),
    );
    const retained = selectRetainedRecoveryOutbox(prior, recorded, height);
    expect(retained[index]).toBe(prior[index]);
    const replay = buildPendingNetworkOutputs([...retained, ...issued]);
    assertRecoveryOutboxMatches(recorded, replay, commitment, height);
    expect(prepareRuntimeOutputRows(height, replay).rows).toEqual(rows);
  });
}

test('reissue keeps its verified slot when other proposals retire in the same frame', () => {
  const first = proposal('1b', 7);
  const second = proposal('1d', 7);
  const anchor = output('1e');
  const previous = [proposal('1a', 7), first, output('1c'), second, anchor];
  const issued = [proposal('1d', 8), proposal('1b', 8)];
  const live = buildPendingNetworkOutputs([first, second, anchor, ...issued]);
  const commitment = prepareRuntimeOutputRows(8, live).commitment;
  const selected = selectRetainedRecoveryOutbox(previous, live, 8);
  expect(selected).toEqual([first, second, anchor]);
  expect(selected[0]).toBe(first);
  expect(selected[1]).toBe(second);
  assertRecoveryOutboxMatches(live, buildPendingNetworkOutputs([...selected, ...issued]), commitment, 8);
  for (const bad of [[], [issued[0]!], [issued[0]!, proposal('1b', 8, 'dd')]]) {
    const replay = buildPendingNetworkOutputs([...selected, ...bad]);
    expect(() => assertRecoveryOutboxMatches(live, replay, commitment, 8))
      .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH');
  }
});

test('a reissued tail keeps its slots before fresh rows, with or without an older anchor', () => {
  const a = proposal('1a', 7);
  const b = proposal('1b', 7);
  const fresh = proposal('1c', 8);
  const retry = proposal('1a', 8, 'dd');
  for (const prefix of [[], [output('1e')]]) {
    for (const [tail, issued] of [
      [[a], [fresh, retry]],
      [[a, b], [proposal('1b', 8), retry, fresh]],
    ] as const) {
      const prior = [...prefix, ...tail];
      const live = buildPendingNetworkOutputs([...prior, ...issued]);
      const committed = prepareRuntimeOutputRows(8, live).commitment;
      const slots = selectRetainedRecoveryOutbox(prior, live, 8);
      expect(slots).toEqual(prior);
      const replay = (rows: readonly RoutedEntityInput[]) =>
        assertRecoveryOutboxMatches(live, buildPendingNetworkOutputs([...slots, ...rows]), committed, 8);
      replay(issued);
      expect(() => replay(issued.filter(row => row !== retry))).toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH');
      expect(() => replay(issued.map(row => row === retry ? proposal('1a', 8) : row)))
        .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH');
    }
  }
  // A delivered key can be issued again after a genuinely new key.
  expect(selectRetainedRecoveryOutbox([a], [fresh, retry], 8)).toEqual([]);
  expect(selectRetainedRecoveryOutbox([a, b], [proposal('1b', 8), retry], 8)).toEqual([b]);
});

test('reissued rows may rebind transport, never the prior signature or an ambiguous identity', () => {
  const prior = proposal('1b', 7);
  const anchor = output('1c');
  const runtimeId = `0x${'1d'.repeat(20)}`;
  const retry = { ...proposal('1b', 8, 'dd'), runtimeId };
  const selected = selectRetainedRecoveryOutbox([prior, anchor], [retry, anchor], 8);
  expect(selected).toEqual([{ ...prior, runtimeId }, anchor]);
  expect(() => selectRetainedRecoveryOutbox([prior, { ...prior, runtimeId }, anchor], [retry, anchor], 8))
    .toThrow('RECOVERY_OUTBOX_PRIOR_IDENTITY_AMBIGUOUS');
});

test('a replacement cannot invent a prior identity, reorder slots or reclaim a retired suffix', () => {
  const old = proposal('1b', 7);
  const other = proposal('1d', 7);
  const anchor = output('1c');
  const retry = proposal('1b', 8);
  const live = buildPendingNetworkOutputs([anchor, retry]);
  const selected = selectRetainedRecoveryOutbox([old, anchor], live, 8);
  expect(selected).toEqual([anchor]);
  assertRecoveryOutboxMatches(live, buildPendingNetworkOutputs([...selected, retry]), prepareRuntimeOutputRows(8, live).commitment, 8);
  for (const [previous, recorded] of [
    [[old, other, anchor], [proposal('1e', 8), anchor]],
    [[old, other, anchor], [proposal('1d', 8), retry, anchor]],
    [[old, output('1d'), anchor], [retry, proposal('1d', 8), anchor]],
    [[old, other, anchor], [retry, retry, anchor]],
  ] as const) {
    const prior = selectRetainedRecoveryOutbox(previous, recorded, 8);
    expect(prior).toEqual([anchor]);
    const actual = buildPendingNetworkOutputs([...prior, ...recorded.slice(0, -1)]);
    expect(() => assertRecoveryOutboxMatches(recorded, actual, prepareRuntimeOutputRows(8, recorded).commitment, 8))
      .toThrow('RECOVERY_JOURNAL_OUTBOX_HASH_MISMATCH');
  }
});

test('retained WAL rows cannot fabricate, alter, repeat, or reorder previous output evidence', () => {
  const previous = [output('1a'), output('1b')];
  expect(() => selectRetainedRecoveryOutbox(previous, [output('1c')], 8))
    .toThrow('RECOVERY_OUTBOX_RETAINED_OUTPUT_UNPROVEN');
  expect(() => selectRetainedRecoveryOutbox(previous, [
    { ...previous[0]!, sourceRuntimeFrame: { height: 6, timestamp: 9_000 } },
  ], 8)).toThrow('RECOVERY_OUTBOX_RETAINED_OUTPUT_UNPROVEN');
  expect(() => selectRetainedRecoveryOutbox(previous, [...previous].reverse(), 8))
    .toThrow('RECOVERY_OUTBOX_RETAINED_ORDER_INVALID');
  expect(() => selectRetainedRecoveryOutbox(previous, [previous[0]!, previous[0]!], 8))
    .toThrow('RECOVERY_OUTBOX_RETAINED_ORDER_INVALID');
});

test('retained output permits a new Runtime route without changing its financial evidence', () => {
  const previous = output('1a');
  const rebound = { ...previous, runtimeId: `0x${'1b'.repeat(20)}` };
  expect(selectRetainedRecoveryOutbox([previous], [rebound], 8)).toEqual([rebound]);
  expect(() => selectRetainedRecoveryOutbox([previous], [{ ...rebound, signerId: `0x${'44'.repeat(20)}` }], 8))
    .toThrow('RECOVERY_OUTBOX_RETAINED_OUTPUT_UNPROVEN');
});

test('a peer re-announcing a new signer never bricks replay through a retained output', () => {
  // The retained frame-7 output still names signer 33; the peer re-announced
  // and frame 8 sent to signer 44. Hints from both made replay throw a
  // signer conflict on every restart.
  const accountInput = { type: 'accountInput', data: {} } as EntityTx;
  const retained = { ...output('1a'), entityTxs: [accountInput] };
  const current = {
    ...retained,
    signerId: `0x${'44'.repeat(20)}`,
    sourceRuntimeFrame: { height: 8, timestamp: 9_500 },
  };
  expect(collectCurrentOutputSignerHints([retained, current], 8))
    .toEqual(new Map([[current.entityId, current.signerId]]));
  expect(() => collectCurrentOutputSignerHints([current, { ...current, signerId: `0x${'55'.repeat(20)}` }], 8))
    .toThrow('RECOVERY_OUTPUT_SIGNER_HINT_CONFLICT');
});

describe("local outbox recipient commitment", () => {
  const seed = 'local-outbox-payload-matching';
  const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
  const entityId = `0x${'11'.repeat(32)}`;
  const peer = `0x${'22'.repeat(32)}`;
  const payment = (amount: bigint): EntityTx => ({ type: 'directPayment', data: {
    targetEntityId: peer, tokenId: 1, amount, route: [entityId, peer], deliveryMode: 'direct',
  } });
  const output = (amount: bigint): RoutedEntityInput => ({
    entityId, signerId: runtimeId, runtimeId, sourceRuntimeFrame: { height: 7, timestamp: 700 },
    entityTxs: [payment(amount)],
  });

  // These are exact-payload index vectors, not signature-verification fixtures.
  // Production retirement receives only inputs returned by authenticated admission.
  test('merged recipient inputs match each original output without requiring transport metadata', () => {
    const rows = [output(100n), output(200n)];
    const merged: EntityInput = { entityId, signerId: runtimeId, entityTxs: [payment(100n), payment(200n)] };
    expect(rows.map(localOutputIncludedIn([merged], rows))).toEqual([true, true]);
    expect(rows.map(localOutputIncludedIn([{ ...merged, entityTxs: [payment(100n)] }], rows))).toEqual([true, false]);
  });

  test('different financial bytes, recipient or signer cannot retire the original output', () => {
    const row = output(100n);
    for (const changed of [output(101n), { ...row, entityId: peer }, { ...row, signerId: `0x${'33'.repeat(20)}` }]) {
      expect(localOutputIncludedIn([changed], [row])(row)).toBe(false);
    }
  });

  test('RAM admission cannot retire an output; committed input retires only the matching local row', () => {
    const env = createEmptyEnv(seed);
    env.runtimeId = runtimeId;
    const first = output(100n);
    const deferred = output(200n);
    const remote = { ...first, runtimeId: `0x${'44'.repeat(20)}` };
    env.pendingNetworkOutputs = [first, remote, deferred];
    env.runtimeMempool = { runtimeTxs: [], entityInputs: [first, deferred] };
    retireAppliedLocalOutputs(env, []);
    expect(env.pendingNetworkOutputs).toEqual([first, remote, deferred]);
    retireAppliedLocalOutputs(env, [first]);
    expect(env.pendingNetworkOutputs).toEqual([remote, deferred]);
    retireAppliedLocalOutputs(env, [deferred]);
    expect(env.pendingNetworkOutputs).toEqual([remote]);
  });
});
