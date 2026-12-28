import { describe, expect, test } from 'bun:test';

import { getValidatorExecutionForFrame } from '../../../../entity/consensus/leader/certificates';
import type { EntityCandidate, EntityFrame } from '../../../../entity/types';

const candidate = {
  frameHash: 'frame',
  height: 2,
  state: { height: 2 },
} as EntityCandidate;
const frame = { hash: 'frame', height: 2 } as EntityFrame;

describe('FinTS Entity candidate view', () => {
  test('binds one candidate to its exact frame without cloning', () => {
    expect(getValidatorExecutionForFrame({ candidate }, frame)).toBe(candidate);
  });

  test('rejects candidate/frame mixing', () => {
    expect(getValidatorExecutionForFrame({ candidate }, { ...frame, hash: 'other' })).toBeUndefined();
    expect(getValidatorExecutionForFrame({ candidate }, { ...frame, height: 3 })).toBeUndefined();
    expect(getValidatorExecutionForFrame({ candidate: { ...candidate, height: 3 } }, { ...frame, height: 3 })).toBeUndefined();
  });
});
