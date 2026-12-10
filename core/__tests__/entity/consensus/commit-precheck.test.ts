import { describe, expect, test } from 'bun:test';
import { hasVerifiedEntityCommitPrecertificate } from '../../../entity/consensus/commit/precheck';
import { createEntityFrameHashFromStateRoot } from '../../../entity/consensus/frame';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { EntityFrame, EntityReplica } from '../../../entity/types';
import type { EntityConsensusInput } from '../../../entity/consensus/input/types';

const ENTITY_ID = '0x1111111111111111111111111111111111111111111111111111111111111111';
const SIGNER_1 = '0x1111111111111111111111111111111111111111';
const SIGNER_2 = '0x2222222222222222222222222222222222222222';
const DIGEST_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DIGEST_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DIGEST_C = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

const buildFixture = (overrides?: {
  validators?: string[];
  threshold?: bigint;
  commitQC?: unknown;
  collectedSigs?: unknown;
  hashesToSign?: unknown;
}) => {
  const frameHash = createEntityFrameHashFromStateRoot(
    DIGEST_A,
    1,
    1700000000000,
    [],
    [],
    ENTITY_ID,
    DIGEST_B,
    DIGEST_C,
  );
  const hashesToSign = overrides?.hashesToSign ?? [
    { type: 'entityFrame', hash: frameHash },
  ];
  const baseFrame = {
    parentFrameHash: DIGEST_A,
    height: 1,
    timestamp: 1700000000000,
    txs: [],
    events: [],
    stateRoot: DIGEST_B,
    authorityRoot: DIGEST_C,
    hash: frameHash,
    phase: 'locked',
    leader: { proposer: SIGNER_1, view: 0 },
    hashesToSign,
    collectedSigs: overrides?.collectedSigs ?? new Map([[SIGNER_1, ['0xsig']]]),
    commitQC: overrides?.commitQC,
  } as unknown as EntityFrame;

  const replica = {
    entityId: ENTITY_ID,
    signerId: SIGNER_1,
    lockedFrame: baseFrame,
    state: {
      entityId: ENTITY_ID,
      height: 0,
      config: {
        mode: 'proposer-based',
        validators: overrides?.validators ?? [SIGNER_1],
        shares: { [SIGNER_1]: 1n, [SIGNER_2]: 1n },
        threshold: overrides?.threshold ?? 1n,
      },
    },
  } as unknown as EntityReplica;

  const env = {
    state: {
      eReplicas: new Map([[`${ENTITY_ID}:${SIGNER_1}`, replica]]),
    },
  } as unknown as EntityRuntimeContext;

  const input = {
    entityId: ENTITY_ID,
    signerId: SIGNER_1,
    proposedFrame: baseFrame,
  } as unknown as EntityConsensusInput;

  return { env, input };
};

describe('commit precheck validation guards', () => {
  test('returns false instead of throwing on malformed commitQC string fields', () => {
    const { env, input } = buildFixture({
      validators: [SIGNER_1, SIGNER_2],
      commitQC: { entityId: 123, frameHash: null, height: 1, parentFrameHash: DIGEST_A },
    });
    expect(hasVerifiedEntityCommitPrecertificate(env, input)).toBe(false);
  });

  test('returns false instead of throwing when collectedSigs is not a Map', () => {
    const { env, input } = buildFixture({
      collectedSigs: { [SIGNER_1]: ['0xsig'] },
    });
    expect(hasVerifiedEntityCommitPrecertificate(env, input)).toBe(false);
  });

  test('rejects sparse signature arrays and blank signatures', () => {
    const sparseSigs = new Array(1);
    const { env: env1, input: input1 } = buildFixture({
      collectedSigs: new Map([[SIGNER_1, sparseSigs]]),
    });
    expect(hasVerifiedEntityCommitPrecertificate(env1, input1)).toBe(false);

    const { env: env2, input: input2 } = buildFixture({
      collectedSigs: new Map([[SIGNER_1, ['   ']]]),
    });
    expect(hasVerifiedEntityCommitPrecertificate(env2, input2)).toBe(false);
  });

  test('rejects non-positive threshold even with empty collectedSigs', () => {
    const { env, input } = buildFixture({
      threshold: 0n,
      collectedSigs: new Map(),
    });
    expect(hasVerifiedEntityCommitPrecertificate(env, input)).toBe(false);
  });
});
