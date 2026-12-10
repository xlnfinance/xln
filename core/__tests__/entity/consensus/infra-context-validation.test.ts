import { describe, expect, test } from 'bun:test';

import { validateEntityInfraContext } from '../../../entity/consensus/frame/infra-context-validation';

const ENTITY_ID = `0x${'1'.repeat(64)}`;
const SIGNER_ID = 'signer-1';
const REPLICA_ID = `${ENTITY_ID}:${SIGNER_ID}`;

const baseContext = () => ({
  version: 1,
  proposerReplicaId: REPLICA_ID,
  entityId: ENTITY_ID,
  proposerSignerId: SIGNER_ID,
  parentFrameHash: 'genesis',
  height: 1,
  gossipProfiles: [],
  peerAssertions: [],
  htlc: {
    version: 1,
    entries: [],
    originated: [],
  },
});

describe('validateEntityInfraContext hardening', () => {
  test('accepts valid canonical infra context', () => {
    const decoded = validateEntityInfraContext(baseContext());
    expect(decoded.parentFrameHash).toBe('genesis');
    expect(decoded.proposerSignerId).toBe(SIGNER_ID);
  });

  test('rejects non-string coerced proposerSignerId, proposerReplicaId, and parentFrameHash (including Symbol/null-proto)', () => {
    for (const bad of [{ toString: () => SIGNER_ID }, Symbol('s'), Object.create(null)]) {
      expect(() =>
        validateEntityInfraContext({ ...baseContext(), proposerSignerId: bad }),
      ).toThrow('ENTITY_INFRA_PROPOSER_SIGNER_ID_INVALID');
    }
    for (const bad of [{ toString: () => REPLICA_ID }, Symbol('r'), Object.create(null)]) {
      expect(() =>
        validateEntityInfraContext({ ...baseContext(), proposerReplicaId: bad }),
      ).toThrow('ENTITY_INFRA_PROPOSER_REPLICA_ID_INVALID');
    }
    for (const bad of [{ toString: () => 'genesis' }, Symbol('p'), Object.create(null)]) {
      expect(() =>
        validateEntityInfraContext({ ...baseContext(), parentFrameHash: bad }),
      ).toThrow('ENTITY_INFRA_PARENT_HASH_INVALID');
    }
  });

  test('rejects sparse arrays in gossipProfiles and peerAssertions', () => {
    const sparseProfiles = new Array(2);
    expect(() =>
      validateEntityInfraContext({ ...baseContext(), gossipProfiles: sparseProfiles }),
    ).toThrow('ENTITY_INFRA_PROFILES_INVALID');

    const sparsePeers = new Array(2);
    expect(() =>
      validateEntityInfraContext({ ...baseContext(), peerAssertions: sparsePeers }),
    ).toThrow('ENTITY_INFRA_PEER_ASSERTION_INVALID:0');
  });
});
