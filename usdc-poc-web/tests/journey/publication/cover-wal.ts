import { strict as assert } from 'node:assert';
import { constants, cpSync, lstatSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256, Transaction } from 'ethers';
import { Level } from 'level';
import { evmAttemptSlot } from '../../../../core/storage/queries/evm-attempts';
import { assertStorageFrameHash } from '../../../../core/storage/read/integrity/native-authority';
import {
  listStorageSnapshotHeights,
  readStorageFrameRecord,
  readStorageHead,
} from '../../../../core/storage/read/read';
import type { RuntimeDbLike, RuntimeFrame } from '../../../../core/storage/types';

function signedAttempt(raw: string, height: number) {
  try {
    const wire = Transaction.from(raw);
    assert(wire.type === 2 && wire.from && wire.hash);
    assert.equal(keccak256(raw), wire.hash);
    return { hash: wire.hash, bytes: (raw.length - 2) / 2, slot: evmAttemptSlot(wire.chainId, wire.from, wire.nonce) };
  } catch {
    // Ethers errors can include the complete signed input.
    throw new Error(`Invalid signed Hub EVM attempt at height ${height}`);
  }
}

function frameAttempts(frame: RuntimeFrame, frameHash: string) {
  const attempts = [];
  for (const tx of frame.runtimeInput.runtimeTxs) {
    if (
      tx.type !== 'recordJPreparedTransaction' &&
      tx.type !== 'replaceJPreparedTransaction' &&
      tx.type !== 'recordEvmWalletApproval'
    )
      continue;
    attempts.push({
      height: frame.height,
      frameHash,
      ...signedAttempt(tx.data.rawTransaction, frame.height),
      kind: tx.type,
      attemptId: tx.type === 'recordEvmWalletApproval' ? null : tx.data.attemptId,
    });
  }
  return attempts;
}

async function findCover(db: RuntimeDbLike, hash: string) {
  const head = await readStorageHead(db);
  assert(head && head.latestHeight > 0, 'Hub WAL is empty');
  const snapshots = await listStorageSnapshotHeights(db);
  const retainedFrom = snapshots.find(height => height <= head.latestSnapshotHeight) ?? 1;
  const attempts = [];
  let nextPrevHash: string | undefined;
  for (let height = head.latestHeight; height >= retainedFrom; height--) {
    const frame = await readStorageFrameRecord(db, height);
    assert(frame, `Missing Hub WAL frame ${height}`);
    const frameHash = assertStorageFrameHash(frame);
    if (height < head.latestHeight) assert.equal(frameHash, nextPrevHash, `Broken Hub WAL chain at ${height}`);
    nextPrevHash = frame.prevFrameHash;
    attempts.push(...frameAttempts(frame, frameHash));
  }
  const cover = attempts.find(attempt => attempt.hash === hash);
  assert(cover && cover.kind === 'recordJPreparedTransaction' && cover.attemptId, 'Missing original Hub cover wire');
  assert.equal(attempts.filter(attempt => attempt.slot === cover.slot).length, 1, 'Duplicate or replaced Hub cover');
  return { ...cover, attemptId: cover.attemptId, retainedFrom, latestHeight: head.latestHeight };
}

/** Call after stand.close(). Level opens only the private copy of the stopped Hub WAL. */
export async function inspectCoverWal(directory: string, hubRuntimeId: string, hash: string) {
  assert.match(hubRuntimeId, /^0x[0-9a-f]{40}$/i);
  assert.match(hash, /^0x[0-9a-f]{64}$/i);
  const source = join(directory, 'db', `${hubRuntimeId.toLowerCase()}-wal`);
  const scratch = await mkdtemp(join(tmpdir(), 'xln-cover-wal-'));
  try {
    const path = join(scratch, 'wal');
    cpSync(source, path, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      filter(entry) {
        const stat = lstatSync(entry);
        assert(stat.isFile() || stat.isDirectory(), 'Invalid Hub WAL entry');
        return true;
      },
    });
    const db = new Level<Buffer, Buffer>(path, {
      createIfMissing: false,
      keyEncoding: 'binary',
      valueEncoding: 'buffer',
    });
    try {
      await db.open();
      return await findCover(db, hash.toLowerCase());
    } finally {
      await db.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
