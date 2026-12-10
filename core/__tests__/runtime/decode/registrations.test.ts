import assert from 'node:assert/strict';
import {
  validateConsensusConfig,
  validateJurisdictionImportRequest,
  validateNumberedRecord,
  validateRegistrationEvidence,
} from '../../../runtime/decode/registrations';

const HASH = '0x' + 'aa'.repeat(32);

const makeConsensusConfig = (overrides: Record<string, unknown> = {}) => ({
  mode: 'proposer-based',
  threshold: 1n,
  validators: ['v1'],
  shares: { v1: 1n },
  ...overrides,
});

const makeImportRequest = (overrides: Record<string, unknown> = {}) => ({
  name: 'eth',
  chainId: 1,
  ticker: 'ETH',
  rpcs: ['https://rpc.example'],
  ...overrides,
});

const makeEvidence = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  source: 'EntityRegistered',
  stackKey: 'eth',
  entityId: 'e1',
  boardHash: HASH,
  activationHeight: 1,
  blockHash: HASH,
  transactionHash: HASH,
  transactionIndex: 0,
  logIndex: 0,
  emitter: '0x1234',
  topics: [HASH],
  data: '0x',
  rawLogDigest: HASH,
  receiptLogIndex: 0,
  observedThroughHeight: 10,
  observedTipBlockHash: HASH,
  observedHeadHeight: 10,
  confirmationDepth: 1,
  witnessRuntimeId: 'rt1',
  witnessSignature: '0x99',
  receiptsRoot: HASH,
  encodedReceipt: '0x01',
  receiptProofNodes: ['0x02'],
  ...overrides,
});

let passed = 0;
const run = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

run('accepts valid consensus config, import request, and registration evidence', () => {
  validateConsensusConfig(makeConsensusConfig(), 'CFG');
  validateJurisdictionImportRequest(makeImportRequest(), 'IMP');
  validateRegistrationEvidence(makeEvidence(), 'EV');
});

run('rejects sparse validators array in validateConsensusConfig', () => {
  const sparse: unknown[] = [];
  sparse[0] = 'v1';
  sparse[2] = 'v2';
  assert.throws(
    () => validateConsensusConfig(makeConsensusConfig({ validators: sparse }), 'CFG'),
    /CFG_VALIDATORS_1/,
  );
});

run('rejects empty and duplicate validators in validateConsensusConfig', () => {
  assert.throws(
    () => validateConsensusConfig(makeConsensusConfig({ validators: [] }), 'CFG'),
    /CFG_VALIDATORS_EMPTY/,
  );
  assert.throws(
    () => validateConsensusConfig(makeConsensusConfig({ validators: ['v1', 'v1'] }), 'CFG'),
    /CFG_VALIDATORS_DUPLICATE/,
  );
});

run('rejects negative and inverted rebalancePolicyUsd limits', () => {
  const makeWithPolicy = (policy: Record<string, unknown>) =>
    makeConsensusConfig({
      jurisdiction: {
        address: '0x1',
        name: 'eth',
        entityRegistryAddress: '0x2',
        depositoryAddress: '0x3',
        rebalancePolicyUsd: policy,
      },
    });
  assert.throws(
    () => validateConsensusConfig(makeWithPolicy({ r2cRequestSoftLimit: -1, hardLimit: 10, maxFee: 1 }), 'CFG'),
    /CFG_JURISDICTION_REBALANCE_r2cRequestSoftLimit/,
  );
  assert.throws(
    () => validateConsensusConfig(makeWithPolicy({ r2cRequestSoftLimit: 5, hardLimit: -1, maxFee: 1 }), 'CFG'),
    /CFG_JURISDICTION_REBALANCE_hardLimit/,
  );
  assert.throws(
    () => validateConsensusConfig(makeWithPolicy({ r2cRequestSoftLimit: 5, hardLimit: 10, maxFee: -0.5 }), 'CFG'),
    /CFG_JURISDICTION_REBALANCE_maxFee/,
  );
  assert.throws(
    () => validateConsensusConfig(makeWithPolicy({ r2cRequestSoftLimit: 20, hardLimit: 10, maxFee: 1 }), 'CFG'),
    /CFG_JURISDICTION_REBALANCE_SOFT_EXCEEDS_HARD/,
  );
});

run('rejects sparse rpcs and tokens arrays in validateJurisdictionImportRequest', () => {
  const sparseRpcs: unknown[] = [];
  sparseRpcs[1] = 'https://rpc.example';
  assert.throws(
    () => validateJurisdictionImportRequest(makeImportRequest({ rpcs: sparseRpcs }), 'IMP'),
    /IMP_RPCS_0/,
  );
  const sparseTokens = new Array(2);
  assert.throws(
    () => validateJurisdictionImportRequest(makeImportRequest({ tokens: sparseTokens }), 'IMP'),
    /IMP_TOKENS_0/,
  );
});

run('rejects sparse topics and receiptProofNodes in validateRegistrationEvidence', () => {
  const sparseTopics = new Array(2);
  sparseTopics[0] = HASH;
  assert.throws(
    () => validateRegistrationEvidence(makeEvidence({ topics: sparseTopics }), 'EV'),
    /EV_TOPICS_1/,
  );
  const sparseNodes = new Array(2);
  sparseNodes[0] = '0x02';
  assert.throws(
    () => validateRegistrationEvidence(makeEvidence({ receiptProofNodes: sparseNodes }), 'EV'),
    /EV_PROOF_NODES_1/,
  );
});

run('rejects prototype-inherited receiptKind spoofing in validateRegistrationEvidence', () => {
  const proto = { receiptKind: 'tron-rpc-attested' };
  const spoofed = Object.assign(Object.create(proto), makeEvidence());
  assert.throws(() => validateRegistrationEvidence(spoofed, 'EV'));
});

run('rejects sparse results array in validateNumberedRecord', () => {
  const sparseResults = new Array(1);
  assert.throws(
    () =>
      validateNumberedRecord(
        {
          status: 'completed',
          intentId: 'i1',
          requestHash: HASH,
          transactionHash: HASH,
          results: sparseResults,
        },
        'NUM',
      ),
    /NUM_RESULTS_0/,
  );
});

console.log(`ALL ${passed} TESTS PASSED`);
