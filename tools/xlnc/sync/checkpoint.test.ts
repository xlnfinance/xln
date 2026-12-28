import { expect, test } from 'bun:test';
import { ZeroAddress, ZeroHash } from 'ethers';
import evidence from '../../../docs/evidence/xlnc-20261219/gas-lab.json';
import { RpcTransportUnavailableError } from '../../../core/protocol/errors/j-adapter-failure';
import { XLNC } from '../network';
import { agreedCheckpoint, checkpointHeader, checkpointTarget, type Checkpoint } from './checkpoint';

const block = evidence.fullBlockHeader;
const validators = [
  '0x0efeca133fa16e2946dcc47cf4c63baecf1a382a',
  '0x6a953b1c99d58cd60927b9bd95f7a97f13e16a01',
  '0x745e6519f12c9f3d7077fe0ee46bd50d54236238',
  '0xb641fcf468e4e7ff16c38c34e8c4715bb03edd93',
];
const checkpoint: Checkpoint = {
  number: Number(block.number),
  hash: block.hash,
  stateRoot: block.stateRoot,
  totalDifficulty: block.totalDifficulty,
  genesisHash: block.parentHash,
};

test('the Besu 25.9.0 XLNC header needs our validators, intact roots and explicit cumulative difficulty', () => {
  expect(checkpointHeader(block, validators)).toMatchObject({
    number: 346, hash: block.hash, stateRoot: block.stateRoot, totalDifficulty: '0x15b',
  });
  expect(() => checkpointHeader(block, [ZeroAddress, ...validators.slice(1)])).toThrow('CHECKPOINT_VALIDATORS');
  expect(() => checkpointHeader({ ...block, hash: block.parentHash }, validators)).toThrow('CHECKPOINT_HASH');
  expect(() => checkpointHeader({ ...block, stateRoot: block.parentHash }, validators)).toThrow();
  for (const totalDifficulty of [undefined, null, '0x0', block.number, '0x15c']) {
    expect(() => checkpointHeader({ ...block, totalDifficulty }, validators)).toThrow('CHECKPOINT_DIFFICULTY');
  }
});

const now = Number(block.timestamp);
const tips = validators.map((signer, i) => ({
  signer, port: XLNC.rpcPort + i, number: 350 - i, genesisHash: checkpoint.genesisHash, timestamp: now, receivedMs: now * 1000,
}));
const target = (rows: typeof tips, lag = 3) => checkpointTarget(rows, lag, XLNC.blockPeriodSeconds);

test('the third-highest fresh validator determines the height even with one node unavailable', () => {
  expect(target([...tips].reverse()).number).toBe(345);
  expect(target(tips.slice(1)).number).toBe(344);
  expect(target(tips, 0).voters).toHaveLength(3);
  expect(target(tips, 343).number).toBe(5);
  for (const lag of [-1, 0.5, 344, 347, Infinity]) expect(() => target(tips, lag)).toThrow();
  expect(() => target(tips.slice(2))).toThrow('QUORUM');
  expect(() => target(tips.map(row => ({ ...row, signer: validators[0]! })))).toThrow('DUPLICATE_VALIDATOR');
});

test('exclude stale, future and different genesis replies before selecting the height', () => {
  const period = XLNC.blockPeriodSeconds;
  const boundary = (now + 2 * period) * 1000;
  expect(target(tips.map(row => ({ ...row, receivedMs: boundary }))).number).toBe(345);
  expect(() => target(tips.map(row => ({ ...row, receivedMs: boundary + 1 })))).toThrow('QUORUM');
  for (const change of [{ timestamp: now - 2 * period - 1 }, { timestamp: now + 1 }, { genesisHash: block.hash }]) {
    const changed = (n: number) => tips.map((tip, i) => i < n ? { ...tip, ...change } : tip);
    expect(target(changed(1)).number).toBe(344);
    expect(() => target(changed(2))).toThrow('QUORUM');
  }
});

test('stale matching tips can recover, but conflicting genesis does not qualify as a temporary outage', () => {
  const stale = tips.map(row => ({ ...row, timestamp: now - 3 * XLNC.blockPeriodSeconds }));
  expect(() => target(stale)).toThrow(RpcTransportUnavailableError);
  const conflict = stale.map((tip, i) => i < 2 ? { ...tip, genesisHash: block.hash } : tip);
  expect(() => target(conflict)).toThrow('QUORUM');
  expect(() => target(conflict)).not.toThrow(RpcTransportUnavailableError);
});

test('three independent votes agree on the entire checkpoint, including genesis and total difficulty', () => {
  const votes = validators.map(signer => ({ signer, checkpoint }));
  expect(agreedCheckpoint(votes.slice(1))).toEqual(checkpoint);
  expect(() => agreedCheckpoint([...votes.slice(0, 2), ...votes.slice(0, 2)])).toThrow('NO_QUORUM');
  for (const change of [
    { number: checkpoint.number + 1 }, { hash: ZeroHash }, { genesisHash: block.hash },
    { stateRoot: block.hash }, { totalDifficulty: '0x15c' },
  ]) {
    const split = (n: number) => votes.map((vote, i) =>
      i < n ? { ...vote, checkpoint: { ...checkpoint, ...change } } : vote);
    expect(agreedCheckpoint(split(1))).toEqual(checkpoint);
    expect(() => agreedCheckpoint(split(2))).toThrow('NO_QUORUM');
  }
});
