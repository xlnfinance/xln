import { expect, test } from 'bun:test';

import {
  decodeRuntimeEntityInputsEnvelope,
  MAX_P2P_ENTITY_INPUTS,
} from '../../../node/network/p2p/auth/entity-input-envelope';
import { unpackTransportValue } from '../../../protocol/serialization/binary-codec';

const runtimeId = `0x${'11'.repeat(20)}`;
const sourceSignature = `0x${'11'.repeat(65)}`;

test('P2P entity-input envelope rejects unknown outer fields', () => {
  expect(() => decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 1,
    sourceRuntimeTimestamp: 2,
    entityInputs: [],
    unexpected: true,
  })).toThrow(
    'P2P_ENTITY_INPUTS_ENVELOPE_FIELDS_INVALID:missing=none:extra=unexpected',
  );
});

test('P2P atomic cohort rejects unknown fields before Runtime admission', () => {
  expect(() => decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 1,
    sourceRuntimeTimestamp: 2,
    entityInputs: [
      { entityId: 'a', signerId: 's', runtimeId, entityTxs: [{ type: 'chat' }] },
      { entityId: 'b', signerId: 's', runtimeId, entityTxs: [{ type: 'chat' }] },
    ],
    atomicCrossJurisdictionPair: {
      phase: 'proposal',
      pairKey: 'pair',
      unexpected: true,
    },
  })).toThrow(
    'P2P_ENTITY_INPUTS_ENVELOPE_ATOMIC_PAIR_FIELDS_INVALID:missing=none:extra=unexpected',
  );
});

test('P2P envelope rejects oversized entity batches before decoding entries', () => {
  expect(() => decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 1,
    sourceRuntimeTimestamp: 2,
    entityInputs: Array.from({ length: MAX_P2P_ENTITY_INPUTS + 1 }, () => null),
  })).toThrow(
    `P2P_ENTITY_INPUTS_ENVELOPE_INPUTS_TOO_MANY:${MAX_P2P_ENTITY_INPUTS + 1}:${MAX_P2P_ENTITY_INPUTS}`,
  );
});

test('P2P decoder mints identity and coordinate brands only after exact validation', () => {
  const entityId = `0x${'22'.repeat(32)}`;
  const decoded = decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 7,
    sourceRuntimeTimestamp: 8_000,
    entityInputs: [
      {
        entityId,
        signerId: 'signer-1',
        runtimeId,
        entityTxs: [{ type: 'chat', data: { from: 'signer-1', message: 'hi' } }],
      },
    ],
  });
  expect(decoded.sourceRuntimeId).toBe(runtimeId);
  expect(decoded.sourceRuntimeHeight).toBe(7);
  expect(decoded.sourceRuntimeTimestamp).toBe(8_000);
  expect(decoded.entityInputs[0]?.entityId).toBe(entityId);

  expect(() => decodeRuntimeEntityInputsEnvelope({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 7,
    sourceRuntimeTimestamp: 8_000,
    entityInputs: [
      { entityId: 'not-an-entity-id', signerId: 'signer-1', runtimeId, entityTxs: [{ type: 'chat' }] },
    ],
  })).toThrow('Invalid EntityId');
});

test('P2P decoder runs the exact AccountInput decoder before Runtime admission', () => {
  // Without this, a peer ACK lacking `height` reached applyAccountInput and
  // threw ACCOUNT_INPUT_HEIGHT_NORMALIZATION_INVARIANT, a Runtime halt. At the
  // envelope it fails only this message and the peer session.
  const fromEntityId = `0x${'33'.repeat(32)}`;
  const toEntityId = `0x${'44'.repeat(32)}`;
  const envelopeWithAck = (ack: Record<string, unknown>) => ({
    sourceRuntimeId: runtimeId,
    sourceSignature,
    sourceRuntimeHeight: 7,
    sourceRuntimeTimestamp: 8_000,
    entityInputs: [{
      entityId: toEntityId,
      signerId: 'signer-1',
      runtimeId,
      entityTxs: [{
        type: 'accountInput',
        data: {
          kind: 'ack',
          fromEntityId,
          toEntityId,
          domain: { chainId: 31337, depositoryAddress: `0x${'55'.repeat(20)}` },
          disputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
          ack,
        },
      }],
    }],
  });
  const frameHash = `0x${'66'.repeat(32)}`;
  expect(decodeRuntimeEntityInputsEnvelope(envelopeWithAck({ height: 1, frameHash }))
    .entityInputs[0]?.entityTxs).toHaveLength(1);
  expect(() => decodeRuntimeEntityInputsEnvelope(envelopeWithAck({ frameHash })))
    .toThrow('P2P_ENTITY_INPUTS_ENVELOPE_INPUT_0_TX_0_DATA_ACK_FIELDS:missing=height');
  expect(() => decodeRuntimeEntityInputsEnvelope(envelopeWithAck({ height: 1, frameHash: 7 })))
    .toThrow('P2P_ENTITY_INPUTS_ENVELOPE_INPUT_0_TX_0_DATA_ACK_FRAME_HASH');
});

// A peer needs no board seat to send these lanes. The Runtime reducer reads
// them while it merges inputs, after the frame started to mutate: a throw
// there halts the whole Runtime, so the envelope must refuse them first.
const peerEnvelope = (payload: Record<string, unknown>) => ({
  sourceRuntimeId: runtimeId,
  sourceSignature,
  sourceRuntimeHeight: 7,
  sourceRuntimeTimestamp: 8_000,
  entityInputs: [{ entityId: `0x${'22'.repeat(32)}`, signerId: 'signer-1', runtimeId, ...payload }],
});
const hash = `0x${'66'.repeat(32)}`;
const compactSignature = `0x${'77'.repeat(65)}`;
const leaderVote = {
  entityId: `0x${'22'.repeat(32)}`,
  targetHeight: 1,
  previousFrameHash: 'genesis',
  fromView: 0,
  toView: 1,
  previousLeaderId: 'signer-1',
  nextLeaderId: 'signer-2',
  voterId: 'signer-1',
  signature: compactSignature,
};
const bftVote = {
  phase: 'prepare',
  entityId: `0x${'22'.repeat(32)}`,
  boardHash: hash,
  parentFrameHash: hash,
  height: 1,
  view: 0,
  frameHash: hash,
  voterId: 'signer-1',
  signature: compactSignature,
};
const jPrefix = (overrides: Record<string, unknown>) => ({
  jPrefixAttestations: new Map([['signer-1', {
    version: 1,
    entityId: `0x${'22'.repeat(32)}`,
    targetEntityHeight: 1,
    parentFrameHash: hash,
    validatorId: 'signer-1',
    jurisdictionRef: 'stack:1',
    baseHeight: 0,
    scannedThroughHeight: 1,
    tipBlockHash: hash,
    eventHistoryRoot: hash,
    rangeHash: hash,
    blocks: [],
    headers: [],
    signature: compactSignature,
    ...overrides,
  }]]),
});
const precommits = (bundle: Map<unknown, unknown>) => ({
  hashPrecommitFrame: { height: 1, frameHash: hash },
  hashPrecommits: bundle,
});
const accountAck = (height: number) => ({
  entityTxs: [{
    type: 'accountInput',
    data: {
      kind: 'ack',
      fromEntityId: `0x${'33'.repeat(32)}`,
      toEntityId: `0x${'22'.repeat(32)}`,
      domain: { chainId: 31337, depositoryAddress: `0x${'55'.repeat(20)}` },
      disputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
      ack: { height, frameHash: hash },
    },
  }],
});

// A float64 sign bit is all it takes to put -0 on the wire.
const negativeZero = unpackTransportValue(Uint8Array.from([0xcb, 0x80, 0, 0, 0, 0, 0, 0, 0])) as number;

test('P2P decoder accepts every well-formed consensus lane', () => {
  for (const payload of [
    { leaderTimeoutVote: leaderVote },
    { bftMessage: { kind: 'vote', vote: bftVote } },
    jPrefix({}),
    precommits(new Map([['signer-1', [compactSignature]]])),
    accountAck(1),
  ]) expect(decodeRuntimeEntityInputsEnvelope(peerEnvelope(payload)).entityInputs).toHaveLength(1);
});

test.each([
  ['an empty leader vote', { leaderTimeoutVote: {} }],
  ['a leader vote with negative-zero view', { leaderTimeoutVote: { ...leaderVote, fromView: negativeZero } }],
  ['a non-array precommit bundle', precommits(new Map([['signer-1', 123]]))],
  ['a non-string precommit signer', precommits(new Map([[7, [compactSignature]]]))],
  ['a missing J-prefix block', jPrefix({ blocks: [undefined] })],
  ['a scalar J-prefix block', jPrefix({ blocks: [5] })],
  ['a J-prefix block without events', jPrefix({ blocks: [{ blockNumber: 1 }] })],
  ['an Account ACK with negative-zero height', accountAck(negativeZero)],
  ['a smuggled atomic pair', {
    entityTxs: [{ type: 'chat', data: { from: 'signer-1', message: 'hi' } }],
    atomicCrossJurisdictionPair: { phase: 'proposal', pairKey: 'pair' },
  }],
])('P2P decoder refuses %s before Runtime admission', (_name, payload: Record<string, unknown>) => {
  expect(() => decodeRuntimeEntityInputsEnvelope(peerEnvelope(payload))).toThrow();
});
