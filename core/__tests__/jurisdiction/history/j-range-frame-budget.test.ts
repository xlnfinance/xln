import { createEntityFrameCandidateState } from '../../../entity/state-clone';
import { describe, expect, test } from 'bun:test';

import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
} from '../../../account/crypto';
import { applyJEvent } from '../../../entity/tx/j-events';
import {
  MAX_ENTITY_FRAME_J_RANGE_BYTES,
  assertEntityFrameJRangeBudget,
  canonicalEntityFrameJRangePayloadByteLength,
  canonicalJRangeBodiesByteLength,
  selectEntityTxsWithinJRangeBudget,
} from '../../../jurisdiction/machine/range-budget';
import {
  buildCertifiedJPrefixTx,
  buildJPrefixCertificate,
  buildLocalJPrefixAttestation,
  mergeJPrefixAttestations,
  restoreJPrefixRound,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { canonicalJurisdictionEventsHash } from '../../../jurisdiction/machine/event-observation';
import { EMPTY_J_HISTORY_ROOT } from '../../../jurisdiction/machine/history-consensus';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { createEmptyEnv } from '../../../runtime';
import { cloneEntityState, emptyEntityAccountMap } from '../../helpers/entity-account-map';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { RuntimeReplica } from '../../../runtime/types';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEventBlock, JurisdictionEventData, ValidatorJEventBlock, ValidatorJHistory } from '../../../types/jurisdiction-events';

const HASH = `0x${'11'.repeat(32)}`;
const SIGNATURE = `0x${'22'.repeat(65)}`;

const eventBlock = (height: number, padding = ''): JurisdictionEventBlock => ({
  blockNumber: height,
  blockHash: HASH,
  eventsHash: HASH,
  events: [{
    blockNumber: height,
    blockHash: HASH,
    transactionHash: HASH,
    logIndex: 0,
    eventIndex: 0,
    type: 'SecretRevealed',
    data: { hashlock: HASH, revealer: HASH, secret: padding },
  }],
});

const rangeData = (
  baseHeight: number,
  scannedThroughHeight: number,
  blocks: JurisdictionEventBlock[] = [],
): JurisdictionEventData => ({
  from: `0x${'33'.repeat(20)}`,
  jurisdictionRef: `stack:31337:0x${'44'.repeat(20)}`,
  baseHeight,
  scannedThroughHeight,
  tipBlockHash: HASH,
  eventHistoryRoot: HASH,
  rangeHash: HASH,
  blocks,
  signature: SIGNATURE,
  observedAt: scannedThroughHeight,
});

const jRangeTx = (
  baseHeight: number,
  scannedThroughHeight: number,
  blocks: JurisdictionEventBlock[] = [],
): Extract<EntityTx, { type: 'j_event' }> => ({
  type: 'j_event',
  data: rangeData(baseHeight, scannedThroughHeight, blocks),
});

const ordinaryTx: EntityTx = {
  type: 'profile-update',
  data: { profile: { name: 'after-range' } },
};
const scheduledWakeTx: EntityTx = {
  type: 'scheduledWake',
  data: { version: 1, proposerSignerId: `0x${'33'.repeat(20)}`, dueAt: 1, jobs: [] },
};

const installSigner = (env: RuntimeReplica, label: string): string => {
  const signerId = deriveSignerAddressSync(env.runtimeSeed!, label).toLowerCase();
  registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, label));
  return signerId;
};

const prefixState = (validators: string[]): EntityState => ({
  entityId: `0x${'55'.repeat(32)}`,
  height: 0,
  prevFrameHash: 'genesis',
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: BigInt(validators.length),
    validators,
    shares: Object.fromEntries(validators.map((validator) => [validator, 1n])),
    jurisdiction: {
      name: 'JRangeBudget',
      address: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress: `0x${'44'.repeat(20)}`,
      entityRegistryAddress: `0x${'66'.repeat(20)}`,
      registrationBlock: 10,
    },
  },
  reserves: new Map(),
  accounts: emptyEntityAccountMap(`0x${'55'.repeat(32)}`),
  lastFinalizedJHeight: 10,
  jHistoryFinality: {
    jurisdictionRef: `stack:31337:0x${'44'.repeat(20)}`,
    baseHeight: 0,
    finalizedThroughHeight: 10,
    tipBlockHash: `0x${'0a'.padStart(64, '0')}`,
    eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
    proposerSignerId: validators[0]!,
    proposerSignature: '0xgenesis',
    entityHeight: 0,
  },
  profile: { name: 'J budget', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

const historyThrough = (
  scannedThroughHeight: number,
  blocks: ValidatorJEventBlock[] = [],
): ValidatorJHistory => recordValidatorJHistory(undefined, {
  jurisdictionRef: `stack:31337:0x${'44'.repeat(20)}`,
  scannedThroughHeight,
  tipBlockHash: `0x${scannedThroughHeight.toString(16).padStart(64, '0')}`,
  headers: Array.from({ length: scannedThroughHeight - 9 }, (_, index) => {
    const jHeight = 10 + index;
    return { jHeight, jBlockHash: `0x${jHeight.toString(16).padStart(64, '0')}` };
  }),
  blocks,
});

const validatorEventBlock = (height: number): ValidatorJEventBlock => {
  const jBlockHash = `0x${height.toString(16).padStart(64, '0')}`;
  const events = eventBlock(height).events.map((event) => ({ ...event, blockHash: jBlockHash }));
  return {
    jurisdictionRef: `stack:31337:0x${'44'.repeat(20)}`,
    jHeight: height,
    jBlockHash,
    eventsHash: canonicalJurisdictionEventsHash(events),
    events,
  };
};

const withExactFramePayloadBytes = (targetBytes: number): EntityTx => {
  const empty = jRangeTx(10, 11, [eventBlock(11)]);
  const baseBytes = canonicalEntityFrameJRangePayloadByteLength([empty]);
  let paddingBytes = targetBytes - baseBytes;
  if (paddingBytes < 0) throw new Error(`TEST_TARGET_BELOW_BASE:${targetBytes}:${baseBytes}`);
  let exact = jRangeTx(10, 11, [eventBlock(11, 'x'.repeat(paddingBytes))]);
  let actual = canonicalEntityFrameJRangePayloadByteLength([exact]);
  paddingBytes += targetBytes - actual;
  exact = jRangeTx(10, 11, [eventBlock(11, 'x'.repeat(paddingBytes))]);
  actual = canonicalEntityFrameJRangePayloadByteLength([exact]);
  if (actual !== targetBytes) throw new Error(`TEST_EXACT_PAYLOAD_SIZE_MISMATCH:${actual}:${targetBytes}`);
  return exact;
};

const withExactBodyPayloadBytes = (targetBytes: number): EntityTx => {
  const empty = jRangeTx(10, 11, [eventBlock(11)]);
  const baseBytes = canonicalJRangeBodiesByteLength([empty.data]);
  let paddingBytes = targetBytes - baseBytes;
  if (paddingBytes < 0) throw new Error(`TEST_BODY_TARGET_BELOW_BASE:${targetBytes}:${baseBytes}`);
  let exact = jRangeTx(10, 11, [eventBlock(11, 'x'.repeat(paddingBytes))]);
  let actual = canonicalJRangeBodiesByteLength([exact.data]);
  paddingBytes += targetBytes - actual;
  exact = jRangeTx(10, 11, [eventBlock(11, 'x'.repeat(paddingBytes))]);
  actual = canonicalJRangeBodiesByteLength([exact.data]);
  if (actual !== targetBytes) throw new Error(`TEST_EXACT_BODY_SIZE_MISMATCH:${actual}:${targetBytes}`);
  return exact;
};

describe('Entity frame J-range budget', () => {
  test('accepts every available contiguous height when the canonical payload fits 10 MiB', () => {
    expect(() => assertEntityFrameJRangeBudget([jRangeTx(100, 165)])).not.toThrow();
    expect(() => assertEntityFrameJRangeBudget([jRangeTx(100, 1_000_100)])).not.toThrow();
  });

  test('the state transition rejects an oversized byte payload before touching Entity state', async () => {
    const env = createEmptyEnv('j-range-budget-pre-mutation');
    const proposerId = installSigner(env, 'pre-mutation-proposer');
    const state = prefixState([proposerId]);
    state.leaderState = { activeValidatorId: proposerId, view: 0, changedAtHeight: 0 };
    const oversizedTx = withExactFramePayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES + 1);
    if (oversizedTx.type !== 'j_event') throw new Error('TEST_J_RANGE_TX_MISSING');
    const oversized = structuredClone(oversizedTx.data);
    oversized.from = proposerId;
    const before = cloneEntityState(state);

    await expect((async () => applyJEvent(createEntityFrameCandidateState(state), oversized, env, { candidateEffects: [] }))())
      .rejects.toThrow(
        `J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:${MAX_ENTITY_FRAME_J_RANGE_BYTES + 1}:${MAX_ENTITY_FRAME_J_RANGE_BYTES}`,
      );
    expect(state).toEqual(before);
  });

  test('measures one canonical UTF-8 payload for the entire frame at 10 MiB / +1 boundaries', () => {
    const exact = withExactFramePayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    expect(() => assertEntityFrameJRangeBudget([exact])).not.toThrow();

    const plusOne = withExactFramePayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES + 1);
    expect(() => assertEntityFrameJRangeBudget([plusOne]))
      .toThrow(`J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:${MAX_ENTITY_FRAME_J_RANGE_BYTES + 1}:${MAX_ENTITY_FRAME_J_RANGE_BYTES}`);

    const ascii = jRangeTx(10, 11, [eventBlock(11, 'x')]);
    const unicode = jRangeTx(10, 11, [eventBlock(11, '💥')]);
    expect(
      canonicalEntityFrameJRangePayloadByteLength([unicode]) -
      canonicalEntityFrameJRangePayloadByteLength([ascii]),
    ).toBe(3);
  });

  test('counts proposer authentication bytes instead of accepting a body-only 10 MiB payload', () => {
    const bodyAtLimit = withExactBodyPayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    expect(canonicalJRangeBodiesByteLength([
      (bodyAtLimit as Extract<EntityTx, { type: 'j_event' }>).data,
    ])).toBe(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    expect(canonicalEntityFrameJRangePayloadByteLength([bodyAtLimit]))
      .toBeGreaterThan(MAX_ENTITY_FRAME_J_RANGE_BYTES);
    expect(() => assertEntityFrameJRangeBudget([bodyAtLimit]))
      .toThrow('J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:');
  });

  test('aggregates more than 64 heights without deferring when the byte budget fits', () => {
    const first = jRangeTx(10, 42);
    const second = jRangeTx(42, 74);
    expect(() => assertEntityFrameJRangeBudget([first, second])).not.toThrow();

    const suffix = jRangeTx(74, 75);
    expect(() => assertEntityFrameJRangeBudget([first, second, suffix])).not.toThrow();

    const selected = selectEntityTxsWithinJRangeBudget([
      scheduledWakeTx,
      first,
      ordinaryTx,
      second,
      suffix,
    ]);
    expect(selected.txs).toEqual([scheduledWakeTx, first, ordinaryTx, second, suffix]);
    expect(selected.txs[0]).toBe(scheduledWakeTx);
    expect(selected.deferredJRangeCount).toBe(0);

    const laterOrdinary = structuredClone(ordinaryTx);
    const ordered = selectEntityTxsWithinJRangeBudget([
      first,
      second,
      suffix,
      laterOrdinary,
    ]);
    expect(ordered.txs).toEqual([first, second, suffix, laterOrdinary]);
  });

  test('defers a whole range when only the aggregate canonical byte budget is exceeded', () => {
    const first = withExactFramePayloadBytes(6 * 1024 * 1024);
    const second = withExactFramePayloadBytes(6 * 1024 * 1024);
    expect(() => assertEntityFrameJRangeBudget([first])).not.toThrow();
    expect(() => assertEntityFrameJRangeBudget([second])).not.toThrow();
    expect(() => assertEntityFrameJRangeBudget([first, second]))
      .toThrow('J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:');

    const selected = selectEntityTxsWithinJRangeBudget([first, second]);
    expect(selected.txs).toEqual([first]);
    expect(selected.deferredJRangeCount).toBe(1);
  });

  test('never splits a J-block and fails loudly when one block cannot fit', () => {
    const first = jRangeTx(10, 11, [eventBlock(11)]);
    const enormousBlock = withExactFramePayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES + 1);
    expect(() => selectEntityTxsWithinJRangeBudget([first, enormousBlock, ordinaryTx]))
      .toThrow('J_RANGE_SINGLE_RANGE_UNPROPOSABLE');
    expect(() => selectEntityTxsWithinJRangeBudget([enormousBlock]))
      .toThrow('J_RANGE_SINGLE_RANGE_UNPROPOSABLE');
  });
});

describe('budgeted exact J-prefix catch-up', () => {
  test('attests the entire available 65-block prefix when it fits the canonical byte budget', () => {
    const env = createEmptyEnv('j-range-budget-full-catch-up');
    const proposerId = installSigner(env, 'full-catch-up-proposer');
    const validatorId = installSigner(env, 'full-catch-up-validator');
    const state = prefixState([proposerId, validatorId]);
    const history = historyThrough(75, Array.from({ length: 65 }, (_, index) => validatorEventBlock(11 + index)));
    const proposerHead = buildLocalJPrefixAttestation(env, {
      entityId: state.entityId,
      signerId: proposerId,
      state,
      mempool: [],
      isProposer: true,
      jHistory: history,
    })!;

    expect(proposerHead.baseHeight).toBe(10);
    expect(proposerHead.scannedThroughHeight).toBe(75);
    expect(proposerHead).not.toHaveProperty('headers');
    expect(proposerHead.blocks).toHaveLength(65);
    expect(canonicalEntityFrameJRangePayloadByteLength([{
      type: 'j_event',
      data: {
        from: proposerId,
        signature: SIGNATURE,
        observedAt: proposerHead.scannedThroughHeight,
        ...proposerHead,
      },
    }])).toBeLessThanOrEqual(MAX_ENTITY_FRAME_J_RANGE_BYTES);
  });

  test('certifies the full 65-block local head, restores identically, and leaves no suffix', () => {
    const env = createEmptyEnv('j-range-budget-catch-up');
    const proposerId = installSigner(env, 'budget-proposer');
    const validatorId = installSigner(env, 'budget-validator');
    const state = prefixState([proposerId, validatorId]);
    const history = historyThrough(75);
    const proposerReplica: EntityReplica = {
      entityId: state.entityId,
      signerId: proposerId,
      entityEncPubKey: '',
      state: cloneEntityState(state),
      mempool: [],
      isProposer: true,
      jHistory: structuredClone(history),
    };
    const validatorReplica: EntityReplica = {
      ...proposerReplica,
      signerId: validatorId,
      isProposer: false,
      state: cloneEntityState(state),
      jHistory: structuredClone(history),
    };
    const proposerHead = buildLocalJPrefixAttestation(env, proposerReplica)!;
    const validatorHead = buildLocalJPrefixAttestation(env, validatorReplica)!;
    expect(proposerHead.scannedThroughHeight).toBe(75);
    expect(proposerHead).not.toHaveProperty('headers');
    expect(validatorHead.scannedThroughHeight).toBe(75);

    const round = mergeJPrefixAttestations(env, state, undefined, new Map([
      [proposerId, proposerHead],
      [validatorId, validatorHead],
    ]));
    const restored = restoreJPrefixRound(env, state, structuredClone(round));
    expect(restored.certificate?.selected.scannedThroughHeight).toBe(75);
    const certificate = buildJPrefixCertificate(state, restored.attestations)!;
    const proposerTx = buildCertifiedJPrefixTx(env, proposerReplica, certificate, proposerId);
    const failoverTx = buildCertifiedJPrefixTx(env, proposerReplica, certificate, validatorId);
    expect(() => assertEntityFrameJRangeBudget([proposerTx])).not.toThrow();
    expect(() => assertEntityFrameJRangeBudget([failoverTx])).not.toThrow();
    expect(proposerTx.data.blocks).toEqual(failoverTx.data.blocks);

    const advancedState = cloneEntityState(state);
    advancedState.lastFinalizedJHeight = 75;
    advancedState.jHistoryFinality = {
      ...advancedState.jHistoryFinality!,
      baseHeight: 10,
      finalizedThroughHeight: 75,
      tipBlockHash: `0x${'4b'.padStart(64, '0')}`,
      entityHeight: 1,
    };
    const caughtUp = buildLocalJPrefixAttestation(env, {
      ...proposerReplica,
      state: advancedState,
      jHistory: history,
    })!;
    expect(caughtUp.baseHeight).toBe(75);
    expect(caughtUp.scannedThroughHeight).toBe(75);
    expect(caughtUp).not.toHaveProperty('headers');
  });

  test('halts on a single event-bearing block whose canonical body exceeds 10 MiB', () => {
    const env = createEmptyEnv('j-range-budget-huge-block');
    const proposerId = installSigner(env, 'huge-block-proposer');
    const state = prefixState([proposerId]);
    const enormousTx = withExactBodyPayloadBytes(MAX_ENTITY_FRAME_J_RANGE_BYTES + 1);
    if (enormousTx.type !== 'j_event') throw new Error('TEST_J_RANGE_TX_MISSING');
    const block = structuredClone(enormousTx.data.blocks[0]!);
    block.blockHash = `0x${'0b'.padStart(64, '0')}`;
    block.events = block.events.map((event) => ({ ...event, blockHash: block.blockHash }));
    block.eventsHash = canonicalJurisdictionEventsHash(block.events);
    const history = historyThrough(11, [{
      jurisdictionRef: enormousTx.data.jurisdictionRef,
      jHeight: 11,
      jBlockHash: block.blockHash,
      eventsHash: block.eventsHash,
      events: block.events,
    }]);
    const replica: EntityReplica = {
      entityId: state.entityId,
      signerId: proposerId,
      state,
      mempool: [],
      isProposer: true,
      jHistory: history,
    };
    expect(() => buildLocalJPrefixAttestation(env, replica))
      .toThrow('J_RANGE_SINGLE_BLOCK_UNPROPOSABLE:11');
  });
});
