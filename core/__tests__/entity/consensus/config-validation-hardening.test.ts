import assert from 'node:assert/strict';
import {
  calculateQuorumPower,
  isSingleSignerBoard,
  validateConsensusConfig,
} from '../../../entity/consensus/config-validation';
import type { ConsensusConfig } from '../../../entity/types';

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
};

test('isSingleSignerBoard blocks prototype-chain share lookup', () => {
  const protoShares = Object.create({ '0xalice': 10n });
  const cfg = {
    mode: 'proposer-based',
    threshold: 5n,
    validators: ['0xalice'],
    shares: protoShares,
  } as unknown as ConsensusConfig;
  assert.equal(isSingleSignerBoard(cfg), false);
});

test('isSingleSignerBoard rejects missing, zero, negative, or coerced threshold/share', () => {
  assert.equal(
    isSingleSignerBoard({
      mode: 'proposer-based',
      threshold: undefined,
      validators: ['0xalice'],
      shares: { '0xalice': 0n },
    } as unknown as ConsensusConfig),
    false,
  );
  assert.equal(
    isSingleSignerBoard({
      mode: 'proposer-based',
      threshold: 0n,
      validators: ['0xalice'],
      shares: { '0xalice': 1n },
    } as unknown as ConsensusConfig),
    false,
  );
  assert.equal(
    isSingleSignerBoard({
      mode: 'proposer-based',
      threshold: 1n,
      validators: ['0xalice'],
      shares: { '0xalice': true },
    } as unknown as ConsensusConfig),
    false,
  );
  assert.equal(
    isSingleSignerBoard({
      mode: 'proposer-based',
      threshold: 5n,
      validators: ['0xalice'],
      shares: { '0xalice': 5n },
    } as unknown as ConsensusConfig),
    true,
  );
});

test('calculateQuorumPower rejects sparse signers, non-string/blank signers, and sparse validators', () => {
  const cfg: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: 1n,
    validators: ['0xalice'],
    shares: { '0xalice': 5n },
  };
  const sparseSigners: string[] = ['0xalice'];
  sparseSigners.length = 3;
  assert.throws(() => calculateQuorumPower(cfg, sparseSigners), /ENTITY_QUORUM_SPARSE_SIGNER/);
  assert.throws(() => calculateQuorumPower(cfg, ['   ']), /ENTITY_QUORUM_INVALID_SIGNER/);
  assert.throws(() => calculateQuorumPower(cfg, [123 as unknown as string]), /ENTITY_QUORUM_INVALID_SIGNER/);

  const sparseValidators = new Array(2);
  sparseValidators[0] = '0xalice';
  assert.throws(
    () => calculateQuorumPower({ ...cfg, validators: sparseValidators }, ['0xalice']),
    /ENTITY_QUORUM_SPARSE_VALIDATORS/,
  );
  assert.equal(calculateQuorumPower(cfg, ['0xALICE']), 5n);
});

test('validateConsensusConfig rejects untrimmed share keys', () => {
  assert.throws(
    () =>
      validateConsensusConfig({
        mode: 'proposer-based',
        threshold: 1n,
        validators: ['0xalice'],
        shares: { ' 0xalice ': 1n },
      }),
    /trimmed non-empty string/,
  );
  const ok = validateConsensusConfig({
    mode: 'proposer-based',
    threshold: 1n,
    validators: ['0xalice'],
    shares: { '0xalice': 1n },
  });
  assert.equal(ok.threshold, 1n);
});

console.log(`ALL ${passed} TESTS PASSED (0 failures)`);
