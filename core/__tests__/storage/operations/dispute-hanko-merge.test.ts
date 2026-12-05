import { describe, expect, test } from 'bun:test';

import {
  extractCounterpartyHankoManifest,
  selectStrongerCounterpartyDisputeProof,
} from '../../../node/storage/recovery/bundle/dispute-hanko-merge';
import {
  PersistentEntityAccountMap,
  putEntityAccountCandidate,
} from '../../../entity/state/persistent-account-map';
import {
  commitEntityFrameCandidateState,
  createEntityFrameCandidateState,
} from '../../../entity/state-clone';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { makeAccount } from '../../helpers/cross-j';
import type { EntityReplica, EntityState } from '../../../entity/types';

describe('Multi-signer counterparty dispute Hanko merge & backup manifest', () => {
  test('never clobbers a newer or existing valid counterpartyDisputeProofHanko with stale/empty restore data', () => {
    const strong = {
      counterpartyDisputeProofHanko: '0xdeadbeef01',
      counterpartyDisputeProofNonce: 7,
      counterpartyDisputeProofBodyHash: `0x${'aa'.repeat(32)}`,
      counterpartyDisputeProofProposerIsLeft: true,
      counterpartyDisputeHash: `0x${'bb'.repeat(32)}`,
    };
    const emptyIncoming = {
      counterpartyDisputeProofHanko: undefined,
      counterpartyDisputeProofNonce: 9,
      counterpartyDisputeProofBodyHash: `0x${'cc'.repeat(32)}`,
      counterpartyDisputeProofProposerIsLeft: true,
      counterpartyDisputeHash: `0x${'dd'.repeat(32)}`,
    };
    expect(selectStrongerCounterpartyDisputeProof(strong, emptyIncoming)).toEqual(strong);

    const staleIncoming = {
      counterpartyDisputeProofHanko: '0xoldold',
      counterpartyDisputeProofNonce: 5,
      counterpartyDisputeProofBodyHash: `0x${'11'.repeat(32)}`,
      counterpartyDisputeProofProposerIsLeft: true,
      counterpartyDisputeHash: `0x${'22'.repeat(32)}`,
    };
    expect(selectStrongerCounterpartyDisputeProof(strong, staleIncoming)).toEqual(strong);

    const conflictingSameNonce = {
      counterpartyDisputeProofHanko: '0xother',
      counterpartyDisputeProofNonce: 7,
      counterpartyDisputeProofBodyHash: `0x${'33'.repeat(32)}`,
      counterpartyDisputeProofProposerIsLeft: true,
      counterpartyDisputeHash: `0x${'44'.repeat(32)}`,
    };
    expect(selectStrongerCounterpartyDisputeProof(strong, conflictingSameNonce)).toEqual(strong);

    const upgraded = {
      counterpartyDisputeProofHanko: '0xnewer08',
      counterpartyDisputeProofNonce: 8,
      counterpartyDisputeProofBodyHash: `0x${'55'.repeat(32)}`,
      counterpartyDisputeProofProposerIsLeft: true,
      counterpartyDisputeHash: `0x${'66'.repeat(32)}`,
    };
    expect(selectStrongerCounterpartyDisputeProof(strong, upgraded)).toEqual(upgraded);
  });

  test('extracts durable bilateral Hanko protection manifest per Entity replica', () => {
    const entityId = `0x${'01'.repeat(32)}`;
    const cpA = `0x${'02'.repeat(32)}`;
    const cpB = `0x${'03'.repeat(32)}`;
    const base: EntityState = {
      entityId,
      height: 42,
      timestamp: 10_000,
      nonces: new Map(),
      proposals: new Map(),
      config: { mode: 'proposer-based', threshold: 2n, validators: ['0x11'], shares: { '0x11': 2n } },
      reserves: new Map(),
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      lastFinalizedJHeight: 0,
      profile: { name: 'Co', isHub: false, avatar: '', bio: '', website: '' },
      paybook: { entries: new Map(), feesEarned: 0n },
    };
    const draft = createEntityFrameCandidateState(base);
    const accA = makeAccount(entityId, cpA, 100n);
    accA.counterpartyDisputeProofHanko = '0xabc123';
    accA.counterpartyDisputeProofNonce = 4;
    accA.counterpartyDisputeHash = `0x${'aa'.repeat(32)}`;
    const accB = makeAccount(entityId, cpB, 0n);
    putEntityAccountCandidate(draft.accounts, cpA, accA);
    putEntityAccountCandidate(draft.accounts, cpB, accB);
    commitEntityFrameCandidateState(draft);

    const replica = {
      entityId,
      signerId: '0x1111111111111111111111111111111111111111',
      state: draft,
      mempool: [],
      isProposer: true,
    } as unknown as EntityReplica;

    const manifests = extractCounterpartyHankoManifest([replica]);
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.accountCount).toBe(2);
    expect(manifests[0]?.protectedCount).toBe(1);
    expect(manifests[0]?.protectedAccounts[0]).toEqual({
      counterpartyId: cpA,
      disputeProofNonce: 4,
      disputeHash: `0x${'aa'.repeat(32)}`,
      hasCounterpartyHanko: true,
      hasFrameHanko: false,
      hasSettlementHanko: false,
    });
  });
});
