import { describe, expect, test } from 'bun:test';

import {
  hasCertifiedEntityFrameProofShape,
  isLockedEntityFrame,
  requireCertifiedEntityFrameAfterQuorum,
} from '../../../../entity/consensus/frame/phase-views';
import type { EntityFrame } from '../../../../entity/types';
import { buildEntityHashesToSign } from '../../../../entity/consensus/input/hanko-witness';

const entityId = `0x${'11'.repeat(32)}`;
const frameHash = `0x${'04'.repeat(32)}`;

const frame = (): EntityFrame => ({
  height: 1,
  parentFrameHash: `0x${'01'.repeat(32)}`,
  stateRoot: `0x${'02'.repeat(32)}`,
  authorityRoot: `0x${'03'.repeat(32)}`,
  timestamp: 1,
  entityContext: {
    version: 1,
    proposerReplicaId: `${entityId}:signer`,
    entityId,
    proposerSignerId: 'signer',
    parentFrameHash: `0x${'01'.repeat(32)}`,
    height: 1,
    gossipProfiles: [],
    htlc: { version: 1, entries: [], originated: [] },
    peerAssertions: [],
  },
  txs: [],
  events: [],
  hash: frameHash,
  leader: { proposerSignerId: 'signer', view: 0 },
  hashesToSign: buildEntityHashesToSign(entityId, 1, frameHash),
});

describe('FinTS EntityFrame phase views', () => {
  test('narrows the same object without cloning or changing bytes', () => {
    const candidate = frame();
    expect(isLockedEntityFrame(candidate)).toBe(false);

    candidate.collectedSigs = new Map([['signer', ['signature']]]);
    expect(isLockedEntityFrame(candidate)).toBe(true);

    candidate.hankos = ['hanko'];
    expect(hasCertifiedEntityFrameProofShape(candidate)).toBe(true);
    expect(requireCertifiedEntityFrameAfterQuorum(candidate)).toBe(candidate);
  });

  test('rejects partial signature and Hanko manifests', () => {
    const candidate = frame();
    candidate.collectedSigs = new Map([['signer', []]]);
    expect(isLockedEntityFrame(candidate)).toBe(false);
    candidate.collectedSigs = new Map([['signer', ['signature']]]);
    candidate.hankos = [];
    expect(hasCertifiedEntityFrameProofShape(candidate)).toBe(false);
    expect(() => requireCertifiedEntityFrameAfterQuorum(candidate)).toThrow(
      `ENTITY_FRAME_CERTIFIED_PROOF_SHAPE_INVALID:${candidate.hash}`,
    );
  });

  test('rejects duplicated secondary Hankos and a non-EntityFrame manifest head', () => {
    const duplicated = frame();
    duplicated.collectedSigs = new Map([['signer', ['signature']]]);
    duplicated.hankos = ['frame-hanko', 'secondary-hanko'];
    expect(hasCertifiedEntityFrameProofShape(duplicated)).toBe(false);

    const wrongHead = frame();
    wrongHead.collectedSigs = new Map([['signer', ['signature']]]);
    wrongHead.hankos = ['frame-hanko'];
    const manifestHead = wrongHead.hashesToSign[0];
    if (!manifestHead) throw new Error('TEST_ENTITY_FRAME_MANIFEST_HEAD_MISSING');
    wrongHead.hashesToSign[0] = { ...manifestHead, type: 'accountFrame' };
    expect(hasCertifiedEntityFrameProofShape(wrongHead)).toBe(false);
  });
});
