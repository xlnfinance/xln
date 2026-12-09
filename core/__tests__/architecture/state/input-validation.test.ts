import { expect, test } from 'bun:test';

import { decodeAccountInput } from '../../../account/validation/input-validation';

const ENTITY_A = `0x${'aa'.repeat(32)}`;
const ENTITY_B = `0x${'bb'.repeat(32)}`;
const HASH_1 = `0x${'11'.repeat(32)}`;
const HASH_2 = `0x${'22'.repeat(32)}`;

const baseInput = () => ({
  fromEntityId: ENTITY_A,
  toEntityId: ENTITY_B,
  domain: { chainId: 1, depositoryAddress: `0x${'cc'.repeat(20)}` },
  disputeConfig: { leftResponseSeconds: 3600, rightResponseSeconds: 3600 },
});

test('decodeAccountInput accepts valid ack, dispute, and board_hanko_refresh inputs', () => {
  const ack = decodeAccountInput(
    {
      ...baseInput(),
      kind: 'ack',
      watchSeed: 'seed-1',
      ack: { height: 1, frameHash: HASH_1, frameHanko: '0xdeadbeef' },
    },
    'TEST',
  );
  expect(ack.kind).toBe('ack');

  const dispute = decodeAccountInput(
    {
      ...baseInput(),
      kind: 'dispute',
      disputeHanko: {
        hash: HASH_1,
        proofBodyHash: HASH_2,
        proofNonce: 1,
        proposerIsLeft: true,
        hanko: '0xabcd',
      },
    },
    'TEST',
  );
  expect(dispute.kind).toBe('dispute');
});

test('decodeAccountInput rejects self-directed bilateral account input (fromEntityId === toEntityId)', () => {
  expect(() =>
    decodeAccountInput(
      {
        ...baseInput(),
        fromEntityId: ENTITY_A,
        toEntityId: ENTITY_A,
        kind: 'ack',
        ack: { height: 1, frameHash: HASH_1 },
      },
      'TEST',
    ),
  ).toThrow('TEST_SELF_ENTITY');
});

test('decodeAccountInput rejects empty watchSeed string', () => {
  expect(() =>
    decodeAccountInput(
      {
        ...baseInput(),
        kind: 'ack',
        watchSeed: '',
        ack: { height: 1, frameHash: HASH_1 },
      },
      'TEST',
    ),
  ).toThrow('TEST_WATCH_SEED');
});

test('decodeAccountInput rejects empty frameHanko string in ack and board_hanko_refresh', () => {
  expect(() =>
    decodeAccountInput(
      {
        ...baseInput(),
        kind: 'ack',
        ack: { height: 1, frameHash: HASH_1, frameHanko: '' },
      },
      'TEST',
    ),
  ).toThrow('TEST_ACK_FRAME_HANKO');

  expect(() =>
    decodeAccountInput(
      {
        ...baseInput(),
        kind: 'board_hanko_refresh',
        boardHankoRefresh: { height: 1, frameHash: HASH_1, boardEpoch: 2, frameHanko: '' },
      },
      'TEST',
    ),
  ).toThrow('TEST_BOARD_HANKO_REFRESH_ACK_FRAME_HANKO');
});

test('decodeAccountInput rejects empty dispute hanko string', () => {
  expect(() =>
    decodeAccountInput(
      {
        ...baseInput(),
        kind: 'dispute',
        disputeHanko: {
          hash: HASH_1,
          proofBodyHash: HASH_2,
          proofNonce: 1,
          proposerIsLeft: true,
          hanko: '',
        },
      },
      'TEST',
    ),
  ).toThrow('TEST_DISPUTE_HANKO_HANKO');
});
