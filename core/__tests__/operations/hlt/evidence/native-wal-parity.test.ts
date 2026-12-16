import { expect, test } from 'bun:test';
import { assertNativeWalParity } from '../../../fixtures/hlt/parity/native-wal/compare';

const hash = (byte: string) => '0x' + byte.repeat(32);
const common = {
  runtimeFrameHash: hash('11'), accountsRoot: hash('22'), frameSequenceDigest: hash('33'),
  entityEffectDigest: hash('44'), entityEventDigest: hash('55'), metadataDigest: hash('66'),
};
const ts = [1, 4, 8].map(workers => ({
  ...common, workers, verify: true, ok: true, proof: 'ts-transitions', height: 4, verified: 4, storageHeight: 4,
  metadataFrames: 4, restartHeight: 3, afterRestartFrames: 1, inputs: 20, entityFrames: 2, effectCount: 7,
  eventCount: 9, matched: 2, submitted: 4, executedOffers: 4, users: 2, bilateralHeadsVerified: 2,
  duplicateDeliveries: 0, workerOps: 20, headsHash: hash('77'), entityHead: hash('88'),
  walTreeHash: hash('99'), reconnectedWalTreeHash: hash('aa'),
}));
const rs = [1, 4, 8].map(workers => ({
  ...common, workers, benchmark: 'xlnrs-native-replay-v1', frames: 4, entityInputs: 20, transcriptDigest: hash('bb'),
  accountPhaseMetrics: [{ kind: 'inbound', workerRows: Array(workers).fill(2), workerWorkNanos: Array(workers).fill(1) }],
}));

test('compares all six replays including the reconnect tail', () => {
  expect(assertNativeWalParity(ts, rs)).toMatchObject({ ...common, verified: 4, matched: 2, afterRestartFrames: 1 });
  for (const field of Object.keys(common)) {
    const drift = rs.map(row => row.workers === 4 ? { ...row, [field]: hash('cc') } : row);
    expect(() => assertNativeWalParity(ts, drift)).toThrow(`NATIVE_WAL_MISMATCH:4:${field}`);
    for (const invalid of [undefined, hash('00'), hash('AA'), '0x1']) {
      const corrupt = (row: object) => ({ ...row, [field]: invalid });
      expect(() => assertNativeWalParity(ts.map(corrupt), rs.map(corrupt))).toThrow(`NATIVE_WAL_DIGEST:${field}`);
    }
  }
});

test('rejects partial replay, stale WAL, divergent native reports or an idle worker', () => {
  expect(() => assertNativeWalParity(ts, rs.slice(0, 2))).toThrow('TRIAL_COUNT');
  expect(() => assertNativeWalParity(ts, [rs[0], rs[1], rs[1]])).toThrow('WORKERS');
  expect(() => assertNativeWalParity([{ ...ts[0], walTreeHash: hash('bb') }, ...ts.slice(1)], rs)).toThrow('TS_DIVERGENCE');
  for (const invalid of [{ verified: 3 }, { storageHeight: 5 }, { afterRestartFrames: 0 }, { proof: 'mock' }, { matched: 0 },
    { bilateralHeadsVerified: 1 }, { duplicateDeliveries: 1 }, { metadataFrames: 3 }, { workerOps: 0 }]) {
    expect(() => assertNativeWalParity(ts.map(row => ({ ...row, ...invalid })), rs)).toThrow('NATIVE_WAL');
  }
  for (const invalid of [{ frames: 3 }, { entityInputs: 19 }, { transcriptDigest: hash('cc') }, { benchmark: 'ipc' }]) {
    expect(() => assertNativeWalParity(ts, [rs[0], rs[1], { ...rs[2], ...invalid }])).toThrow('RUST_DIVERGENCE');
  }
  const duplicate = [...rs[0]!.accountPhaseMetrics, ...rs[0]!.accountPhaseMetrics];
  expect(() => assertNativeWalParity(ts, [{ ...rs[0], accountPhaseMetrics: duplicate }, ...rs.slice(1)])).toThrow('INBOUND');
  const idle = { kind: 'inbound', workerRows: [0], workerWorkNanos: [1] };
  expect(() => assertNativeWalParity(ts, [{ ...rs[0], accountPhaseMetrics: [idle] }, ...rs.slice(1)])).toThrow('IDLE');
});
