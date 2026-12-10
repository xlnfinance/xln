import { describe, expect, test } from 'bun:test';

import type { AccountReplica } from '../../../types/account';
import { hasLocalCertifiedDisputeProof, reuseCertifiedDisputeHanko } from '../../../account/consensus/dispute/proof-views';

const account = (): AccountReplica => ({
  entityId: 'left',
  counterpartyId: 'right',
} as AccountReplica);

describe('FinTS dispute proof views', () => {
  test('a local proof tuple is certified only once its Hanko is present', () => {
    const candidate: AccountReplica = Object.assign(account(), {
      currentDisputeHash: 'hash',
      currentDisputeProofBodyHash: 'body',
      currentDisputeProofNonce: 1,
      currentDisputeProofProposerIsLeft: true,
    });
    expect(hasLocalCertifiedDisputeProof(candidate)).toBe(false);
    candidate.currentDisputeProofHanko = 'hanko';
    expect(hasLocalCertifiedDisputeProof(candidate)).toBe(true);
  });
});

test('reused dispute witnesses bind body, side and a nonce beyond on-chain state', () => {
  const proof: AccountReplica = Object.assign(account(), { currentDisputeHash: 'hash', currentDisputeProofBodyHash: 'BODY',
    currentDisputeProofNonce: 2, currentDisputeProofProposerIsLeft: true, currentDisputeProofHanko: 'hanko' });
  expect(reuseCertifiedDisputeHanko(proof, 'body', true, 1)?.hanko).toBe('hanko');
  expect(reuseCertifiedDisputeHanko(proof, 'other', true, 1)).toBeUndefined();
  expect(reuseCertifiedDisputeHanko(proof, 'body', false, 1)).toBeUndefined();
  expect(reuseCertifiedDisputeHanko(proof, 'body', true, 2)).toBeUndefined();
  delete proof.currentDisputeProofHanko;
  expect(reuseCertifiedDisputeHanko(proof, 'body', true, 1)).toBeUndefined();
});

describe('dispute proof view runtime guards', () => {
  test('hasLocalCertifiedDisputeProof fails closed on null/non-object accounts and whitespace fields', () => {
    expect(hasLocalCertifiedDisputeProof(null as unknown as AccountReplica)).toBe(false);
    expect(hasLocalCertifiedDisputeProof(undefined as unknown as AccountReplica)).toBe(false);
    const wsHash = Object.assign(account(), {
      currentDisputeHash: '   ',
      currentDisputeProofBodyHash: 'body',
      currentDisputeProofNonce: 1,
      currentDisputeProofProposerIsLeft: true,
      currentDisputeProofHanko: 'hanko',
    });
    expect(hasLocalCertifiedDisputeProof(wsHash)).toBe(false);
    const wsHanko = Object.assign(account(), {
      currentDisputeHash: 'hash',
      currentDisputeProofBodyHash: 'body',
      currentDisputeProofNonce: 1,
      currentDisputeProofProposerIsLeft: true,
      currentDisputeProofHanko: '\t\n ',
    });
    expect(hasLocalCertifiedDisputeProof(wsHanko)).toBe(false);
  });

  test('reuseCertifiedDisputeHanko fails closed on NaN, negative, fractional, or coerced jNonce and invalid inputs', () => {
    const proof: AccountReplica = Object.assign(account(), {
      currentDisputeHash: 'hash',
      currentDisputeProofBodyHash: 'BODY',
      currentDisputeProofNonce: 2,
      currentDisputeProofProposerIsLeft: true,
      currentDisputeProofHanko: 'hanko',
    });
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, 0)?.hanko).toBe('hanko');
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, Number.NaN)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, -1)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, 0.5)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, null as unknown as number)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, '' as unknown as number)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', true, false as unknown as number)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, '   ', true, 1)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, null as unknown as string, true, 1)).toBeUndefined();
    expect(reuseCertifiedDisputeHanko(proof, 'body', 'true' as unknown as boolean, 1)).toBeUndefined();
  });
});
