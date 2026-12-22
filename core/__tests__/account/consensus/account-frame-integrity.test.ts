import { expect, test } from 'bun:test';

import {
  assertAccountFrameHash,
  canonicalAccountTxForFrameHash,
  computeFrameHash,
} from '../../../account/consensus/frame/hash';
import { decodeAccountFrame } from '../../../account/validation/frame-validation';
import type { AccountFrame } from '../../../types/account';
import { decodeAccountTx } from '../../../account/tx-validation';
import { entity } from '../../helpers/cross-j';

const frame = (): AccountFrame => {
  const value: AccountFrame = {
    height: 1,
    timestamp: 1,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: 'genesis',
    accountStateRoot: `0x${'11'.repeat(32)}`,
    stateHash: '',
  };
  value.stateHash = computeFrameHash(value);
  return value;
};

test('AccountFrame carries one AccountState root and no duplicate financial snapshot', () => {
  const value = frame();
  expect(decodeAccountFrame(value)).toEqual(value);
  expect(() => decodeAccountFrame({ ...value, deltas: [] })).toThrow('AccountFrame.fields');
  expect(() => decodeAccountFrame({ ...value, byLeft: true })).toThrow('AccountFrame.fields');
  expect(() => assertAccountFrameHash(value, 'ACCOUNT_FRAME_HASH_INVALID')).not.toThrow();
});

test('AccountFrame hash binds the canonical state root', () => {
  const value = frame();
  const changed = { ...value, accountStateRoot: `0x${'22'.repeat(32)}` };
  expect(computeFrameHash(changed)).not.toBe(value.stateHash);
});

test('Account frame hashing rejects a malformed J-claim height', () => {
  expect(() => canonicalAccountTxForFrameHash({
    type: 'j_event_claim',
    data: {
      jHeight: Number.NaN,
      jBlockHash: `0x${'22'.repeat(32)}`,
      events: [],
    },
  })).toThrow('ACCOUNT_FRAME_J_EVENT_CLAIM_HEIGHT_INVALID');
});

const settledEvent = (left: string, right: string) => ({
  blockNumber: 5,
  blockHash: `0x${'cc'.repeat(32)}`,
  transactionHash: `0x${'dd'.repeat(32)}`,
  logIndex: 0,
  type: 'AccountSettled' as const,
  data: {
    leftEntity: left, rightEntity: right, tokenId: 1, leftReserve: 0n, rightReserve: 0n,
    collateral: 1n, ondelta: 0n, nonce: 1,
  },
});

test('malformed peer j_event_claim shapes fail at the decoder', () => {
  const event = settledEvent(entity('11'), entity('22'));
  const claim = (data: Record<string, unknown>) => ({
    type: 'j_event_claim',
    data: { jHeight: 5, jBlockHash: `0x${'cc'.repeat(32)}`, events: [event], ...data },
  });
  expect(decodeAccountTx(claim({}), 'PEER')).toBeDefined();
  expect(() => decodeAccountTx(claim({ events: [] }), 'PEER')).toThrow('PEER_DATA_EVENTS');
  expect(() => decodeAccountTx(claim({ events: [event, event] }), 'PEER')).toThrow('PEER_DATA_EVENT_DUPLICATE_1');
  expect(() => decodeAccountTx(claim({ jHeight: 0 }), 'PEER')).toThrow('PEER_DATA_JHEIGHT');
  for (const jBlockHash of ['0x1234', `0x${'AB'.repeat(32)}`]) {
    expect(() => decodeAccountTx(claim({ jBlockHash }), 'PEER')).toThrow('PEER_DATA_JBLOCKHASH');
  }
  expect(() => decodeAccountTx(claim({ leftProof: { version: 1, nodes: [] } }), 'PEER')).toThrow('PEER_DATA');
});
