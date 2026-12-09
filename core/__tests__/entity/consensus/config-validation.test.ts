import { expect, test } from 'bun:test';

import {
  calculateQuorumPower,
  isSingleSignerBoard,
  validateConsensusConfig,
} from '../../../entity/consensus/config-validation';
import type { ConsensusConfig } from '../../../entity/types';

test('isSingleSignerBoard matches case-insensitive share keys accepted by validateConsensusConfig', () => {
  const checksummed = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
  const lowercase = checksummed.toLowerCase();
  const config = validateConsensusConfig({
    mode: 'proposer-based',
    threshold: 5n,
    validators: [checksummed],
    shares: { [lowercase]: 5n },
  });

  expect(calculateQuorumPower(config, [checksummed])).toBe(5n);
  expect(isSingleSignerBoard(config)).toBe(true);
});

test('isSingleSignerBoard rejects zero or negative threshold and zero share', () => {
  const zeroThreshold = {
    mode: 'proposer-based',
    threshold: 0n,
    validators: ['alice'],
    shares: { alice: 0n },
  } as ConsensusConfig;
  const negativeThreshold = {
    mode: 'proposer-based',
    threshold: -1n,
    validators: ['alice'],
    shares: { alice: 0n },
  } as ConsensusConfig;

  expect(isSingleSignerBoard(zeroThreshold)).toBe(false);
  expect(isSingleSignerBoard(negativeThreshold)).toBe(false);
});

test('isSingleSignerBoard returns true when single validator meets positive threshold', () => {
  const config = validateConsensusConfig({
    mode: 'proposer-based',
    threshold: 1n,
    validators: ['alice'],
    shares: { alice: 5n },
  });
  expect(isSingleSignerBoard(config)).toBe(true);
});

test('isSingleSignerBoard returns false when share is below threshold or board has multiple validators', () => {
  const belowThreshold = {
    mode: 'proposer-based',
    threshold: 5n,
    validators: ['alice'],
    shares: { alice: 1n },
  } as ConsensusConfig;
  const multiValidator = validateConsensusConfig({
    mode: 'gossip-based',
    threshold: 5n,
    validators: ['alice', 'bob'],
    shares: { alice: 5n, bob: 5n },
  });

  expect(isSingleSignerBoard(belowThreshold)).toBe(false);
  expect(isSingleSignerBoard(multiValidator)).toBe(false);
});
