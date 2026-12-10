import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeRscoreCheckpointChanges,
  decodeRscoreCheckpointToken,
  rscoreCheckpointBytes,
  rscoreCheckpointList,
  rscoreCheckpointTuple,
} from '../../rscore/checkpoint/checkpoint-wire';

const bytes32 = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

const makeAccountRow = (idFill: number, leafFill = 0xbb): unknown[] => {
  const row: unknown[] = new Array(15).fill(0);
  row[0] = bytes32(idFill);
  row[1] = bytes32(leafFill);
  return row;
};

const makeToken = (base: number | bigint, rev: number | bigint, count = 1): unknown[] => [
  base,
  rev,
  bytes32(0x11),
  bytes32(0x22),
  count,
];

describe('rscore checkpoint-wire security hardening', () => {
  it('decodes valid checkpoint changes with distinct accounts and removed IDs', () => {
    const decoded = decodeRscoreCheckpointChanges([
      makeToken(1, 2, 1),
      makeToken(2, 2, 1),
      [makeAccountRow(0x01)],
      [bytes32(0x02)],
    ]);
    assert.equal(decoded.accounts.length, 1);
    assert.equal(decoded.removed.length, 1);
    assert.equal(decoded.commitToken[1], 2);
  });

  it('rejects sparse arrays in tuples, lists, accounts, and removed', () => {
    const sparseTuple = new Array(5);
    assert.throws(() => rscoreCheckpointTuple(sparseTuple, 5, 'T'), /RSCORE_CHECKPOINT_T_ARITY/);

    const sparseList = new Array(2);
    sparseList[1] = bytes32(0x01);
    assert.throws(() => rscoreCheckpointList(sparseList, 'L'), /RSCORE_CHECKPOINT_L_LIST/);

    const sparseAccounts = new Array(2);
    sparseAccounts[0] = makeAccountRow(0x01);
    assert.throws(
      () => decodeRscoreCheckpointChanges([makeToken(1, 2, 1), makeToken(2, 2, 1), sparseAccounts, []]),
      /RSCORE_CHECKPOINT_ACCOUNTS_LIST/,
    );

    const sparseRemoved = new Array(2);
    sparseRemoved[1] = bytes32(0x02);
    assert.throws(
      () => decodeRscoreCheckpointChanges([makeToken(1, 2, 1), makeToken(2, 2, 1), [], sparseRemoved]),
      /RSCORE_CHECKPOINT_REMOVED_LIST/,
    );
  });

  it('rejects duplicate account IDs in accounts', () => {
    assert.throws(
      () =>
        decodeRscoreCheckpointChanges([
          makeToken(1, 2, 2),
          makeToken(2, 2, 2),
          [makeAccountRow(0xaa, 0x01), makeAccountRow(0xaa, 0x02)],
          [],
        ]),
      /RSCORE_CHECKPOINT_ACCOUNT_DUPLICATE/,
    );
  });

  it('rejects account IDs present in both accounts and removed', () => {
    assert.throws(
      () =>
        decodeRscoreCheckpointChanges([
          makeToken(1, 2, 1),
          makeToken(2, 2, 1),
          [makeAccountRow(0xaa)],
          [bytes32(0xaa)],
        ]),
      /RSCORE_CHECKPOINT_ACCOUNT_REMOVED_CONFLICT/,
    );
  });

  it('rejects invalid arity/length parameters and normalizes -0 in tokens', () => {
    assert.throws(() => rscoreCheckpointTuple([], -1, 'NEG'), /RSCORE_CHECKPOINT_NEG_ARITY/);
    assert.throws(() => rscoreCheckpointTuple([], Number.NaN, 'NAN'), /RSCORE_CHECKPOINT_NAN_ARITY/);
    assert.throws(() => rscoreCheckpointBytes(new Uint8Array(0), -1, 'NEG'), /RSCORE_CHECKPOINT_NEG_BYTES/);
    assert.throws(() => rscoreCheckpointBytes(new Uint8Array(0), Number.NaN, 'NAN'), /RSCORE_CHECKPOINT_NAN_BYTES/);

    const token = decodeRscoreCheckpointToken([-0, -0, bytes32(1), bytes32(2), -0], 'ZERO');
    assert.equal(Object.is(token[0], 0), true);
    assert.equal(Object.is(token[1], 0), true);
    assert.equal(Object.is(token[4], 0), true);
  });

  it('handles subarray Uint8Array views cleanly in token comparison', () => {
    const backing = new Uint8Array(64);
    backing.fill(0x11, 8, 40);
    backing.fill(0x22, 16, 48);
    const rootView = backing.subarray(8, 40);
    const signerView = backing.subarray(16, 48);
    const decoded = decodeRscoreCheckpointChanges([
      [0, 1, rootView, signerView, 0],
      [1, 1, new Uint8Array(rootView), new Uint8Array(signerView), 0],
      [],
      [],
    ]);
    assert.equal(decoded.commitToken[4], 0);
  });
});
