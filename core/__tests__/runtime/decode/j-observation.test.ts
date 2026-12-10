import assert from 'node:assert/strict';
import { validateJObservationData } from '../../../runtime/decode/j-observation';

const HASH = '0x' + 'aa'.repeat(32);

const makeBase = (overrides: Record<string, unknown> = {}) => ({
  entityId: 'e1',
  signerId: 's1',
  jurisdictionRef: 'eth',
  scannedThroughHeight: 1,
  tipBlockHash: HASH,
  blocks: [],
  ...overrides,
});

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('rejects sparse headers array', () => {
  const sparseHeaders = new Array(2);
  assert.throws(
    () => validateJObservationData(makeBase({ headers: sparseHeaders }), 'OBS'),
    /OBS_HEADER_0/,
  );
});

run('rejects sparse blocks array', () => {
  const sparseBlocks = new Array(2);
  assert.throws(
    () => validateJObservationData(makeBase({ blocks: sparseBlocks }), 'OBS'),
    /OBS_BLOCK_0/,
  );
});

run('rejects sparse block.events array', () => {
  const sparseEvents = new Array(2);
  assert.throws(
    () => validateJObservationData(makeBase({
      blocks: [{
        jurisdictionRef: 'eth',
        jHeight: 1,
        jBlockHash: HASH,
        eventsHash: HASH,
        events: sparseEvents,
      }],
    }), 'OBS'),
    /OBS_BLOCK_0_EVENT_0/,
  );
});

run('rejects sparse block.disputeFinalizationEvidence array', () => {
  const sparseEvidence = new Array(2);
  assert.throws(
    () => validateJObservationData(makeBase({
      blocks: [{
        jurisdictionRef: 'eth',
        jHeight: 1,
        jBlockHash: HASH,
        eventsHash: HASH,
        events: [],
        disputeFinalizationEvidence: sparseEvidence,
      }],
    }), 'OBS'),
    /OBS_BLOCK_0_EVIDENCE_0/,
  );
});

console.log(`ALL PASSED: ${passed}/${passed} passed, 0 failed`);
