import { describe, expect, test } from 'bun:test';
import { Signature, Wallet, concat, hexlify, toBeHex } from 'ethers';
import {
  buildJEventRangeDigest,
  buildJHistoryAnchorClaimDigest,
  buildJHistoryAnchorRoot,
  canonicalJEventRangeHash,
  canonicalJHistoryObservationLeaf,
  computeJEventRangeDigest,
  EMPTY_J_HISTORY_ROOT,
  foldJHistoryRoot,
  getJEventRangeTypedData,
  getJHistoryRegistrationBaseHeight,
} from '../../../jurisdiction/machine/history-consensus';
import {
  canonicalDisputeFinalizationEvidenceHash,
  canonicalJurisdictionEventsHash,
} from '../../../jurisdiction/machine/event-observation';
import { compareCanonicalJurisdictionEvents } from '../../../jurisdiction/machine/events/event-normalization';
import {
  createEntityFrameHash,
  createEntityFrameHashFromStateRoot,
} from '../../../entity/consensus/frame';
import { buildEntityHashesToSign } from '../../../entity/consensus/input/hanko-witness';
import { hashEntityFrameCertificate } from '../../../entity/consensus/frame/phase-views';
import { applyEntityInput } from '../../../entity/consensus/index';
import { applyJEvent } from '../../../entity/tx/j-events';
import { createEmptyEnv } from '../../../runtime';
import { emptyEntityAccountMap } from '../../helpers/entity-account-map';
import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  registerSignerKey,
  signAccountFrame,
  verifyAccountSignature,
} from '../../../account/crypto';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import { markLocalJAuthorityRuntimeTx } from '../../../jurisdiction/machine/registration-evidence';
import {
  assertCertifiedJHistoryIntegrity,
  assertValidatorJHistoryIntegrity,
  buildUnsignedJEventRangeAtHeight,
  finalizedJHistoryRoot,
  getValidatorJExpectedBlockHash,
  getJEventRangeValidationError,
  pruneFinalizedValidatorJHistory,
  reconcileJEventRangeWithFinalizedState,
  recordValidatorJHistory,
  rewindValidatorJHistory,
} from '../../../jurisdiction/machine/local-history';
import type { EntityReplica, EntityState } from '../../../entity/types';
import type { JurisdictionEvent, ValidatorJEventBlock } from '../../../types/jurisdiction-events';
import { hashProofBodyStruct } from '../../../protocol/dispute/proof-builder';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';

const depositoryAddress = `0x${'dd'.repeat(20)}`;
const jurisdictionRef = `stack:31337:${depositoryAddress}`;
const entityId = `0x${'ee'.repeat(32)}`;
const leaderId = `0x${'11'.repeat(20)}`;
const validatorId = `0x${'22'.repeat(20)}`;
const previousFrameHash = `0x${'ab'.repeat(32)}`;
const blockHash = (height: number): string => `0x${height.toString(16).padStart(64, '0')}`;
const disputeProofbody = {
  watchSeed: `0x${'32'.repeat(32)}`,
  leftResponseSeconds: 10,
  rightResponseSeconds: 10,
  offdeltas: [],
  tokenIds: [],
  transformers: [],
};
const disputeProofbodyHash = hashProofBodyStruct(disputeProofbody);

const reserveEvent = (height: number, amount: string): JurisdictionEvent => ({
  blockNumber: height,
  blockHash: blockHash(height),
  transactionHash: `0x${(height + 100).toString(16).padStart(64, '0')}`,
  logIndex: 0,
  type: 'ReserveUpdated',
  data: { entity: entityId, tokenId: 1, newBalance: amount },
});

const eventBlock = (height: number, amount: string): ValidatorJEventBlock => {
  const events = [reserveEvent(height, amount)];
  return {
    jurisdictionRef,
    jHeight: height,
    jBlockHash: blockHash(height),
    eventsHash: canonicalJurisdictionEventsHash(events),
    events,
  };
};

const state = (): EntityState => ({
  entityId,
  height: 4,
  prevFrameHash: previousFrameHash,
  timestamp: 100,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 2n,
    validators: [leaderId, validatorId],
    shares: { [leaderId]: 1n, [validatorId]: 1n },
    jurisdiction: {
      name: 'JHistoryTestnet',
      address: 'http://127.0.0.1:8545',
      chainId: 31337,
      depositoryAddress,
      entityProviderAddress: `0x${'aa'.repeat(20)}`,
    },
  },
  reserves: new Map(),
  accounts: emptyEntityAccountMap(entityId),
  lastFinalizedJHeight: 0,
  profile: { name: 'J history', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
});

describe('J validator-local history and Entity-finalized ranges', () => {
  test('folds event blocks by jurisdiction height, independent of delivery order', () => {
    const first = eventBlock(7, '7');
    const second = eventBlock(9, '9');
    const ordered = foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [first, second]);
    const reversed = foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [second, first]);

    expect(reversed).toBe(ordered);
    expect(foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [first])).not.toBe(ordered);
    expect(() => foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [
      first,
      { ...first, eventsHash: `0x${'22'.repeat(32)}` },
    ])).toThrow('J_HISTORY_EQUIVOCATION_AT_HEIGHT:7');
  });

  test('matches the independently fixed evidence-bound J-history leaf vector', () => {
    const observation = {
      jurisdictionRef: 'stack:31337:0x00000000000000000000000000000000000000dd',
      jHeight: 7,
      jBlockHash: `0x${'11'.repeat(32)}`,
      eventsHash: `0x${'22'.repeat(32)}`,
      disputeFinalizationEvidenceHash: `0x${'33'.repeat(32)}`,
    };
    expect(canonicalJHistoryObservationLeaf(observation))
      .toBe('0x102170f17aafa712ef03a338733ddd7f690fb9888b9062ed91e3cf8d48b771bb');
    expect(foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [observation]))
      .toBe('0xee3695ffeafd31c849dd235ee631c09389a477eba163b82e22187857cb61e308');
  });

  test('anchor claim digest matches the Rust kernel vector and binds every field', () => {
    const claim = {
      entityId: `0x${'aa'.repeat(32)}`,
      signerId: `0x${'11'.repeat(20)}`,
      baseHeight: 41,
      jurisdictionRef: `chain:31337:depository:0x${'88'.repeat(20)}`,
      anchorHeight: 4049,
      anchorBlockHash: `0x${'cc'.repeat(32)}`,
      stateRoot: `0x${'dd'.repeat(32)}`,
      provenValuesRoot: `0x${'ee'.repeat(32)}`,
    };
    // Same vector as rscore entity-kernel tests/j_event_parity.rs.
    expect(buildJHistoryAnchorRoot(claim))
      .toBe('0xe9b5cff3f0be460e3ed90d3b9a7ab16b2599de16e71e255252c3334a03290531');
    const digest = buildJHistoryAnchorClaimDigest(claim);
    expect(digest).toBe('0x430b8bb7f2b981eb66ffeaeef08b129921f8d8f18375d9a3f892a3d5996552a6');

    const mutants = [
      { ...claim, entityId: `0x${'ab'.repeat(32)}` },
      { ...claim, signerId: `0x${'12'.repeat(20)}` },
      { ...claim, baseHeight: 40 },
      { ...claim, jurisdictionRef: `chain:31337:depository:0x${'89'.repeat(20)}` },
      { ...claim, anchorHeight: 4050 },
      { ...claim, anchorBlockHash: `0x${'cd'.repeat(32)}` },
      { ...claim, stateRoot: `0x${'de'.repeat(32)}` },
      { ...claim, provenValuesRoot: `0x${'ef'.repeat(32)}` },
    ];
    for (const mutant of mutants) expect(buildJHistoryAnchorClaimDigest(mutant)).not.toBe(digest);
    expect(new Set(mutants.map(buildJHistoryAnchorClaimDigest)).size).toBe(mutants.length);
    expect(buildJEventRangeDigest({
      entityId: claim.entityId,
      jurisdictionRef: claim.jurisdictionRef,
      signerId: claim.signerId,
      baseHeight: claim.baseHeight,
      scannedThroughHeight: claim.anchorHeight,
      tipBlockHash: claim.anchorBlockHash,
      eventHistoryRoot: buildJHistoryAnchorRoot(claim),
      rangeHash: claim.provenValuesRoot,
    })).not.toBe(digest);
    expect(() => buildJHistoryAnchorClaimDigest({ ...claim, anchorHeight: 41 }))
      .toThrow('J_HISTORY_ANCHOR_NOT_AFTER_BASE');
    expect(() => buildJHistoryAnchorClaimDigest({ ...claim, stateRoot: '0x1234' }))
      .toThrow('J_HISTORY_INVALID_ANCHOR_STATE_ROOT');
  });

  test('range digest binds proposer, exact body, range and history root', () => {
    const block = eventBlock(7, '7');
    const blocks = [{
      blockNumber: block.jHeight,
      blockHash: block.jBlockHash,
      eventsHash: block.eventsHash,
      events: block.events,
    }];
    const rangeHash = canonicalJEventRangeHash(jurisdictionRef, blocks);
    const base = {
      entityId,
      jurisdictionRef,
      signerId: 'leader',
      baseHeight: 0,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [block]),
      rangeHash,
    };
    const digest = buildJEventRangeDigest(base);

    expect(buildJEventRangeDigest({ ...base })).toBe(digest);
    expect(buildJEventRangeDigest({ ...base, scannedThroughHeight: 11 })).not.toBe(digest);
    expect(buildJEventRangeDigest({ ...base, signerId: 'other' })).not.toBe(digest);
    expect(canonicalJEventRangeHash(jurisdictionRef, [])).not.toBe(rangeHash);
  });

  test('transaction identity is Hanko-bound when a reducer uses it in state', async () => {
    const firstEvent = reserveEvent(7, '7');
    const secondEvent = { ...firstEvent, transactionHash: `0x${'ab'.repeat(32)}` };
    const makeData = (event: JurisdictionEvent) => {
      const eventsHash = canonicalJurisdictionEventsHash([event]);
      const blocks = [{
        blockNumber: 7,
        blockHash: blockHash(7),
        eventsHash,
        events: [event],
      }];
      return {
        from: 'leader',
        jurisdictionRef,
        baseHeight: 0,
        scannedThroughHeight: 7,
        tipBlockHash: blockHash(7),
        eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [{
          jurisdictionRef,
          jHeight: 7,
          jBlockHash: blockHash(7),
          eventsHash,
        }]),
        rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
        blocks,
        signature: '0xsig',
        observedAt: 7,
      };
    };
    const first = makeData(firstEvent);
    const second = makeData(secondEvent);

    expect(first.blocks[0]!.eventsHash).not.toBe(second.blocks[0]!.eventsHash);
    expect(first.rangeHash).not.toBe(second.rangeHash);
    await expect(createEntityFrameHash('genesis', 5, 100, [{ type: 'j_event', data: first }], state()))
      .resolves.not.toBe(await createEntityFrameHash(
        'genesis',
        5,
        100,
        [{ type: 'j_event', data: second }],
        state(),
      ));
  });

  test('validator ahead of proposer signs only an exact common ordered prefix', () => {
    const proposerBlock = eventBlock(7, '7');
    const laterBlock = eventBlock(12, '12');
    const proposerHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      blocks: [proposerBlock],
    });
    const validatorHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [proposerBlock, laterBlock],
    });
    const unsigned = buildUnsignedJEventRangeAtHeight(state(), proposerHistory, proposerHistory.scannedThroughHeight)!;
    const proposal = { from: leaderId, signature: '0xsig', observedAt: 10, ...unsigned };

    expect(getJEventRangeValidationError(state(), validatorHistory, proposal, leaderId, () => true)).toBeNull();

    const omittedHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [laterBlock],
    });
    expect(getJEventRangeValidationError(state(), omittedHistory, proposal, leaderId, () => true))
      .toBe('J_RANGE_EVENT_BLOCK_COUNT_MISMATCH');

    const substituted = structuredClone(proposal);
    substituted.blocks[0]!.eventsHash = `0x${'ff'.repeat(32)}`;
    expect(getJEventRangeValidationError(state(), validatorHistory, substituted, leaderId, () => true))
      .toBe('J_RANGE_EVENTS_HASH_MISMATCH');
  });

  test('admits a typed proposer range and rejects raw-digest and wrong-domain proofs', async () => {
    const env = createEmptyEnv('j-range-typed-domain');
    env.quietRuntimeLogs = true;
    const wallet = new Wallet(hexlify(deriveSignerKeySync(env.runtimeSeed!, 'j-range-proposer')));
    const signerId = wallet.address.toLowerCase();
    const entityState = state();
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 7,
      coveredFrom: 1,
      tipBlockHash: blockHash(7),
      blocks: [eventBlock(7, '7')],
    });
    const unsigned = buildUnsignedJEventRangeAtHeight(entityState, history, 7)!;
    const range = { entityId, signerId, ...unsigned };
    const { domain, types, message } = getJEventRangeTypedData({ chainId: 31337, depositoryAddress }, range);
    const validate = (walletProof: string) => {
      const { r, s, yParity } = Signature.from(walletProof);
      const signature = concat([r, s, toBeHex(yParity, 1)]);
      return getJEventRangeValidationError(
        entityState, history, { from: signerId, observedAt: 7, ...unsigned, signature }, signerId,
        (candidate, digest, proof) => verifyAccountSignature(env, candidate, digest, proof),
      );
    };

    expect(validate(await wallet.signTypedData(domain, types, message))).toBeNull();
    expect(validate(wallet.signingKey.sign(buildJEventRangeDigest(range)).serialized))
      .toBe('J_RANGE_PROPOSER_SIGNATURE_INVALID');
    expect(validate(await wallet.signTypedData({ ...domain, chainId: 31338n }, types, message)))
      .toBe('J_RANGE_PROPOSER_SIGNATURE_INVALID');
  });

  test('preflight rejects non-canonical event order and observedAt drift before reducer replay', () => {
    const first = reserveEvent(7, '7');
    const second = { ...reserveEvent(7, '8'), logIndex: 1 };
    const events = [first, second].sort(compareCanonicalJurisdictionEvents);
    const localBlock: ValidatorJEventBlock = {
      jurisdictionRef,
      jHeight: 7,
      jBlockHash: blockHash(7),
      eventsHash: canonicalJurisdictionEventsHash(events),
      events,
    };
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      blocks: [localBlock],
    });
    const unsigned = buildUnsignedJEventRangeAtHeight(state(), history, history.scannedThroughHeight)!;
    const canonical = { from: leaderId, signature: '0xsig', observedAt: 7, ...unsigned };

    expect(getJEventRangeValidationError(
      state(),
      history,
      { ...canonical, observedAt: 6 },
      leaderId,
      () => true,
    )).toBe('J_RANGE_OBSERVED_AT_MISMATCH');

    const reversed = structuredClone(canonical);
    reversed.blocks[0]!.events.reverse();
    expect(getJEventRangeValidationError(state(), history, reversed, leaderId, () => true))
      .toBe('J_RANGE_EVENT_ORDER_INVALID');

    expect(getJEventRangeValidationError(state(), history, canonical, leaderId, () => false))
      .toBe('J_RANGE_PROPOSER_SIGNATURE_INVALID');

    const staleState = state();
    staleState.lastFinalizedJHeight = 7;
    staleState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      eventHistoryRoot: unsigned.eventHistoryRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: staleState.height,
    };
    expect(getJEventRangeValidationError(staleState, history, canonical, leaderId, () => false))
      .toBe('J_RANGE_PROPOSER_SIGNATURE_INVALID');
  });

  test('one log carried twice in a block is rejected by the local recorder and the strict decoder', () => {
    const event = reserveEvent(7, '7');
    const duplicated = [event, structuredClone(event)];
    const eventsHash = canonicalJurisdictionEventsHash(duplicated);
    expect(() => recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      blocks: [{ jurisdictionRef, jHeight: 7, jBlockHash: blockHash(7), eventsHash, events: duplicated }],
    })).toThrow('J_HISTORY_LOCAL_EVENT_DUPLICATE');

    const blocks = [{ blockNumber: 7, blockHash: blockHash(7), eventsHash, events: duplicated }];
    const proposal = {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 0,
      scannedThroughHeight: 7,
      observedAt: 7,
      tipBlockHash: blockHash(7),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [
        { jurisdictionRef, jHeight: 7, jBlockHash: blockHash(7), eventsHash },
      ]),
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
      blocks,
      signature: '0xsig',
    };
    expect(getJEventRangeValidationError(state(), undefined, proposal, leaderId, () => true))
      .toBe('J_RANGE_EVENT_DUPLICATE');
  });

  test('rejects validly signed proposer evidence that differs from the validator-local receipt evidence', () => {
    const env = createEmptyEnv('j-evidence-prefix-agreement');
    const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'evidence-proposer').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, 'evidence-proposer'));
    const finalizedEvent: JurisdictionEvent = {
      blockNumber: 7,
      blockHash: blockHash(7),
      transactionHash: `0x${'a7'.repeat(32)}`,
      logIndex: 0,
      type: 'DisputeFinalized',
      data: {
        sender: entityId,
        counterentity: `0x${'cc'.repeat(32)}`,
        initialNonce: '1',
        initialProofbodyHash: disputeProofbodyHash,
        finalProofbodyHash: disputeProofbodyHash,
        finalizationEvidenceHash: disputeProofbodyHash,
        finalProofbody: disputeProofbody,
      },
    };
    const localEvidence = [{
      sender: entityId,
      counterentity: `0x${'cc'.repeat(32)}`,
      initialNonce: '1',
      finalNonce: '2',
      initialProofbodyHash: disputeProofbodyHash,
      finalProofbodyHash: disputeProofbodyHash,
      proposerIsLeft: true,
      leftArguments: '0x',
      rightArguments: '0x',
      startedByLeft: false,
      sig: '0x01',
    }];
    const localBlock: ValidatorJEventBlock = {
      jurisdictionRef,
      jHeight: 7,
      jBlockHash: blockHash(7),
      eventsHash: canonicalJurisdictionEventsHash([finalizedEvent]),
      events: [finalizedEvent],
      disputeFinalizationEvidence: localEvidence,
      disputeFinalizationEvidenceHash: canonicalDisputeFinalizationEvidenceHash(localEvidence),
    };
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      blocks: [localBlock],
    });
    const unsigned = buildUnsignedJEventRangeAtHeight(state(), history, history.scannedThroughHeight)!;
    const forgedEvidence = [{
      ...localEvidence[0]!,
      finalNonce: '999999',
      leftArguments: '0x1234',
    }];
    const forgedBlocks = structuredClone(unsigned.blocks);
    forgedBlocks[0]!.disputeFinalizationEvidence = forgedEvidence;
    forgedBlocks[0]!.disputeFinalizationEvidenceHash = canonicalDisputeFinalizationEvidenceHash(forgedEvidence);
    const forgedUnsigned = {
      ...unsigned,
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [{
        jurisdictionRef,
        jHeight: 7,
        jBlockHash: blockHash(7),
        eventsHash: forgedBlocks[0]!.eventsHash,
        disputeFinalizationEvidenceHash: forgedBlocks[0]!.disputeFinalizationEvidenceHash,
      }]),
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, forgedBlocks),
      blocks: forgedBlocks,
    };
    const digest = computeJEventRangeDigest(jurisdictionRef, { entityId, signerId, ...forgedUnsigned });
    const signature = signAccountFrame(env, signerId, digest);
    expect(verifyAccountSignature(env, signerId, digest, signature)).toBe(true);

    expect(getJEventRangeValidationError(
      state(),
      history,
      { from: signerId, signature, observedAt: 7, ...forgedUnsigned },
      signerId,
      (candidate, candidateDigest, candidateSignature) =>
        verifyAccountSignature(env, candidate, candidateDigest, candidateSignature),
    )).toBe('J_RANGE_EVENT_BLOCK_MISMATCH');

    const certifiedState = state();
    certifiedState.lastFinalizedJHeight = 7;
    certifiedState.jBlockChain = [{
      jurisdictionRef,
      jHeight: 7,
      jBlockHash: localBlock.jBlockHash,
      eventsHash: localBlock.eventsHash,
      disputeFinalizationEvidenceHash: localBlock.disputeFinalizationEvidenceHash,
      events: localBlock.events,
      finalizedAt: 100,
      proposerSignerId: signerId,
      proposerSignature: signature,
    }];
    certifiedState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      eventHistoryRoot: unsigned.eventHistoryRoot,
      proposerSignerId: signerId,
      proposerSignature: signature,
      entityHeight: certifiedState.height,
    };
    expect(reconcileJEventRangeWithFinalizedState(certifiedState, {
      from: signerId,
      signature,
      observedAt: 7,
      ...forgedUnsigned,
    })).toEqual({ kind: 'noop' });
  });

  test('stores reducer evidence in canonical order instead of watcher delivery order', () => {
    const finalizedEvent: JurisdictionEvent = {
      blockNumber: 7,
      blockHash: blockHash(7),
      transactionHash: `0x${'b7'.repeat(32)}`,
      logIndex: 0,
      type: 'DisputeFinalized',
      data: {
        sender: entityId,
        counterentity: `0x${'cc'.repeat(32)}`,
        initialNonce: '1',
        initialProofbodyHash: disputeProofbodyHash,
        finalProofbodyHash: disputeProofbodyHash,
        finalizationEvidenceHash: disputeProofbodyHash,
        finalProofbody: disputeProofbody,
      },
    };
    const evidence = ['2', '999999'].map((finalNonce) => ({
      sender: entityId,
      counterentity: `0x${'cc'.repeat(32)}`,
      initialNonce: '1',
      finalNonce,
      initialProofbodyHash: disputeProofbodyHash,
      finalProofbodyHash: disputeProofbodyHash,
      proposerIsLeft: true,
      leftArguments: finalNonce === '2' ? '0x12' : '0x99',
      rightArguments: '0x',
      startedByLeft: false,
      sig: '0x01',
    }));
    const makeHistory = (orderedEvidence: typeof evidence) => recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 7,
      tipBlockHash: blockHash(7),
      blocks: [{
        jurisdictionRef,
        jHeight: 7,
        jBlockHash: blockHash(7),
        eventsHash: canonicalJurisdictionEventsHash([finalizedEvent]),
        events: [finalizedEvent],
        disputeFinalizationEvidence: orderedEvidence,
        disputeFinalizationEvidenceHash: canonicalDisputeFinalizationEvidenceHash(orderedEvidence),
      }],
    });

    const forward = makeHistory(evidence).eventBlocks.get(7)?.disputeFinalizationEvidence;
    const reversed = makeHistory([...evidence].reverse()).eventBlocks.get(7)?.disputeFinalizationEvidence;
    expect(reversed).toEqual(forward);
    expect(canonicalDisputeFinalizationEvidenceHash(evidence)).not.toBe(
      canonicalDisputeFinalizationEvidenceHash([
        { ...evidence[0]!, proposerIsLeft: false },
        evidence[1]!,
      ]),
    );
  });

  test('validator rejects a validly signed proposal that omits a local DisputeStarted before precommit', async () => {
    const env = createEmptyEnv('j-range-valid-signature-omission');
    const activeLeaderId = deriveSignerAddressSync(env.runtimeSeed!, 'omission-proposer').toLowerCase();
    registerSignerKey(env, activeLeaderId, deriveSignerKeySync(env.runtimeSeed!, 'omission-proposer'));
    const validatorState = state();
    validatorState.config.validators = [activeLeaderId, validatorId];
    validatorState.config.shares = { [activeLeaderId]: 1n, [validatorId]: 1n };
    const disputeStarted: JurisdictionEvent = {
      blockNumber: 7,
      blockHash: blockHash(7),
      transactionHash: `0x${'d7'.repeat(32)}`,
      logIndex: 0,
      type: 'DisputeStarted',
      data: {
        sender: entityId,
        counterentity: `0x${'cc'.repeat(32)}`,
        nonce: '1',
        proposerIsLeft: true,
        proofbodyHash: disputeProofbodyHash,
        initialProofbody: disputeProofbody,
        watchSeed: `0x${'32'.repeat(32)}`,
        starterInitialArguments: '0x',
        starterCounterArguments: '0x',
        starterCounterProofCommitment: '0x0000000000000000000000000000000000000000000000000000000000000000',
        disputeTimeout: 1_700_000_020,
        disputeStartTimestamp: 1_700_000_000,
        leftResponseSeconds: 10,
        rightResponseSeconds: 10,
      },
    };
    const disputeBlock: ValidatorJEventBlock = {
      jurisdictionRef,
      jHeight: 7,
      jBlockHash: blockHash(7),
      eventsHash: canonicalJurisdictionEventsHash([disputeStarted]),
      events: [disputeStarted],
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      coveredFrom: 1,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      blocks: [disputeBlock],
    });
    const maliciousHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      blocks: [],
    });
    const unsigned = buildUnsignedJEventRangeAtHeight(validatorState, maliciousHistory, maliciousHistory.scannedThroughHeight)!;
    const digest = computeJEventRangeDigest(jurisdictionRef, {
      entityId: validatorState.entityId,
      signerId: activeLeaderId,
      ...unsigned,
    });
    const signature = signAccountFrame(env, activeLeaderId, digest);
    expect(verifyAccountSignature(env, activeLeaderId, digest, signature)).toBe(true);
    const tx = {
      type: 'j_event' as const,
      data: { from: activeLeaderId, signature, observedAt: 10, ...unsigned },
    };
    const replica: EntityReplica = {
      entityId: validatorState.entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: validatorState,
      mempool: [],
      isProposer: false,
      jHistory: localHistory,
    };
    const proposalHeight = validatorState.height + 1;
    const stateRoot = `0x${'00'.repeat(32)}`;
    const authorityRoot = `0x${'00'.repeat(32)}`;
    const entityContext = {
      version: 1 as const,
      proposerReplicaId: `${validatorState.entityId}:${activeLeaderId}`,
      entityId: validatorState.entityId,
      proposerSignerId: activeLeaderId,
      parentFrameHash: previousFrameHash,
      height: proposalHeight,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const frameHash = createEntityFrameHashFromStateRoot(
      previousFrameHash,
      proposalHeight,
      validatorState.timestamp,
      [tx],
      [],
      validatorState.entityId,
      stateRoot,
      authorityRoot,
      entityContext,
    );
    const result = await applyEntityInput(env, replica, {
      entityId: validatorState.entityId,
      signerId: validatorId,
      proposedFrame: {
        height: proposalHeight,
        parentFrameHash: previousFrameHash,
        stateRoot,
        authorityRoot,
        timestamp: validatorState.timestamp,
        entityContext,
        txs: [tx],
        events: [],
        hash: frameHash,
        leader: { proposerSignerId: activeLeaderId, view: 0 },
        hashesToSign: buildEntityHashesToSign(
          validatorState.entityId,
          proposalHeight,
          frameHash,
        ),
        collectedSigs: new Map([[activeLeaderId, [
          signAccountFrame(env, activeLeaderId, hashEntityFrameCertificate(validatorState.entityId, proposalHeight, frameHash)),
        ]]]),
      },
    });

    expect(result.outcome).toEqual({ kind: 'rejected', code: 'PROPOSAL_J_RANGE_MISMATCH' });
    expect(result.outputs).toHaveLength(0);
    expect(replica.lockedFrame).toBeUndefined();
  });

  test('catch-up history copies preserve out-of-order entries, the base header and previous snapshots', () => {
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef, scannedThroughHeight: 12, tipBlockHash: blockHash(12),
      blocks: [eventBlock(12, '12'), eventBlock(7, '7'), eventBlock(9, '9')],
    });
    const previous = structuredClone(history);
    const entityState = state();
    entityState.config.jurisdiction!.entityProviderDeploymentBlock = 8;
    entityState.lastFinalizedJHeight = 7;
    const next = recordValidatorJHistory(history, {
      jurisdictionRef, scannedThroughHeight: 13, tipBlockHash: blockHash(13), blocks: [],
      headers: [{ jHeight: 13, jBlockHash: blockHash(13) }],
    }, entityState);
    expect([...next.eventBlocks.keys()]).toEqual([12, 9]);
    expect([...next.blockHashes.keys()]).toEqual([12, 7, 9, 13]);
    expect(next.eventBlocks).not.toBe(history.eventBlocks);
    expect(next.blockHashes).not.toBe(history.blockHashes);
    expect(history).toEqual(previous);
    expect(() => recordValidatorJHistory(next, {
      jurisdictionRef, scannedThroughHeight: 13, tipBlockHash: blockHash(13), blocks: [],
      headers: [{ jHeight: 9, jBlockHash: blockHash(99) }],
    }, entityState)).toThrow('J_HISTORY_LOCAL_REORG_AT_BLOCK:9');
    expect(history).toEqual(previous);
    expect(next.blockHashes.get(9)).toBe(blockHash(9));
  });

  test('prunes only finalized local evidence and retains later observations', () => {
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      blocks: [eventBlock(7, '7'), eventBlock(12, '12')],
    });
    const pruned = pruneFinalizedValidatorJHistory(history, 10)!;

    expect([...pruned.eventBlocks.keys()]).toEqual([12]);
    expect(pruned.blockHashes.has(7)).toBe(false);
    expect(pruned.blockHashes.has(12)).toBe(true);
  });

  test('restores validator history from the trusted registration base before first certification', () => {
    const entityState = state();
    entityState.config.jurisdiction!.entityProviderDeploymentBlock = 19;
    entityState.lastFinalizedJHeight = 18;
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 71,
      tipBlockHash: blockHash(71),
      blocks: [],
    }, entityState);

    expect(history.contiguousThroughHeight).toBe(18);
    expect(() => assertValidatorJHistoryIntegrity(entityState, history)).not.toThrow();
    expect(() => assertValidatorJHistoryIntegrity(entityState, {
      ...history,
      contiguousThroughHeight: 19,
    })).toThrow('J_HISTORY_LOCAL_CONTIGUOUS_HEADER_MISSING:19');
  });

  test('rewinds only validator-private suffix and preserves the E-certified anchor', () => {
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const history = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 11, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [eventBlock(12, '12')],
    });

    const rewound = rewindValidatorJHistory(entityState, history)!;

    expect(rewound.scannedThroughHeight).toBe(10);
    expect([...rewound.eventBlocks]).toEqual([]);
    expect([...rewound.blockHashes]).toEqual([[10, blockHash(10)]]);
    expect(getValidatorJExpectedBlockHash(entityState, rewound, 10)).toBe(blockHash(10));
  });

  test('never rewinds across an E-certified J height', async () => {
    const env = createEmptyEnv('j-finalized-reorg');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: recordValidatorJHistory(undefined, {
        jurisdictionRef,
        scannedThroughHeight: 12,
        tipBlockHash: blockHash(12),
        headers: [10, 11, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
        blocks: [eventBlock(12, '12')],
      }),
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        conflictingHeight: 10,
        conflictingBlockHash: blockHash(10),
      },
    }))).rejects.toThrow('J_HISTORY_FINALIZED_REORG:10');
  });

  test('deletes a pre-anchor registration-base history when that private base reorgs', async () => {
    const env = createEmptyEnv('j-pre-anchor-registration-base-reorg');
    const entityState = state();
    entityState.config.jurisdiction = {
      ...entityState.config.jurisdiction!,
      entityProviderDeploymentBlock: 11,
      registrationBlock: 12,
    };
    entityState.lastFinalizedJHeight = 10;
    assertCertifiedJHistoryIntegrity(entityState);
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: recordValidatorJHistory(undefined, {
        jurisdictionRef,
        scannedThroughHeight: 12,
        tipBlockHash: blockHash(12),
        headers: [10, 11, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
        blocks: [],
      }, entityState),
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        conflictingHeight: 10,
        conflictingBlockHash: `0x${'cc'.repeat(32)}`,
      },
    }))).resolves.toEqual([]);
    expect(replica.jHistory).toBeUndefined();
    expect(replica.state.lastFinalizedJHeight).toBe(10);
    expect(replica.state.jHistoryFinality).toBeUndefined();
  });

  test('halts when a private-chain reorg crosses a locally signed Entity-frame lock', async () => {
    const env = createEmptyEnv('j-signed-lock-reorg');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 11, 12].map((jHeight) => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [eventBlock(12, '12')],
    }, entityState);
    const unsignedRange = buildUnsignedJEventRangeAtHeight(entityState, localHistory, localHistory.scannedThroughHeight);
    if (!unsignedRange) throw new Error('TEST_J_RANGE_MISSING');
    const lockedFrame = {
      height: entityState.height + 1,
      timestamp: entityState.timestamp,
      txs: [{
        type: 'j_event' as const,
        data: { from: leaderId, signature: '0xsig', observedAt: 12, ...unsignedRange },
      }],
      hash: `0x${'ab'.repeat(32)}`,
      leader: { proposerSignerId: leaderId, view: 0 },
      collectedSigs: new Map([[validatorId, ['0xprecommit']]]),
    };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: false,
      jHistory: localHistory,
      lockedFrame,
      candidate: {
        frameHash: lockedFrame.hash,
        height: lockedFrame.height,
        state: { ...entityState, height: entityState.height + 1 },
        outputs: [],
        jOutputs: [],
        hashesToSign: [],
        storageChanges: [],
      },
    };
    env.state.eReplicas.set(`${entityId}:${validatorId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId: validatorId,
        jurisdictionRef,
        conflictingHeight: 12,
        conflictingBlockHash: `0x${'cc'.repeat(32)}`,
      },
    }))).rejects.toThrow('J_HISTORY_SIGNED_LOCK_REORG');
    expect(replica.jHistory?.scannedThroughHeight).toBe(12);
    expect(replica.lockedFrame?.hash).toBe(lockedFrame.hash);
    expect(replica.candidate?.state.height).toBe(entityState.height + 1);
  });

  test('treats the Entity-certified anchor as authoritative when local history is restored empty', async () => {
    const env = createEmptyEnv('j-certified-anchor-authority');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 12,
        tipBlockHash: blockHash(12),
        headers: [
          { jHeight: 10, jBlockHash: `0x${'bb'.repeat(32)}` },
          { jHeight: 12, jBlockHash: blockHash(12) },
        ],
        blocks: [],
      },
    }))).rejects.toThrow('J_HISTORY_FINALIZED_REORG:10');
    expect(replica.jHistory).toBeUndefined();
  });

  test('treats a queued local observation wholly below a newer certified anchor as stale', async () => {
    const env = createEmptyEnv('j-certified-anchor-stale-observation');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 8,
      tipBlockHash: blockHash(8),
      headers: [{ jHeight: 8, jBlockHash: blockHash(8) }],
      blocks: [],
    });
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: localHistory,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 9,
        tipBlockHash: blockHash(9),
        headers: [{ jHeight: 9, jBlockHash: blockHash(9) }],
        blocks: [],
      },
    }))).resolves.toEqual([]);
    expect(replica.jHistory).toEqual(localHistory);
  });

  test('rejects malformed evidence even when the queued observation is wholly stale', async () => {
    const env = createEmptyEnv('j-certified-anchor-malformed-stale-observation');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 8,
      tipBlockHash: blockHash(8),
      headers: [{ jHeight: 8, jBlockHash: blockHash(8) }],
      blocks: [],
    });
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: localHistory,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);
    const malformedBlock = {
      ...eventBlock(9, '9'),
      eventsHash: `0x${'ff'.repeat(32)}`,
    };

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 9,
        tipBlockHash: blockHash(9),
        headers: [{ jHeight: 9, jBlockHash: blockHash(9) }],
        blocks: [malformedBlock],
      },
    }))).rejects.toThrow('J_HISTORY_LOCAL_EVENTS_HASH_MISMATCH');
    expect(replica.jHistory).toEqual(localHistory);
  });

  test('does not let a stale observation mask local corruption at the certified anchor', async () => {
    const env = createEmptyEnv('j-certified-anchor-stale-observation-corruption');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const corruptHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 10,
      tipBlockHash: `0x${'ff'.repeat(32)}`,
      headers: [{ jHeight: 10, jBlockHash: `0x${'ff'.repeat(32)}` }],
      blocks: [],
    });
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: corruptHistory,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 9,
        tipBlockHash: blockHash(9),
        headers: [{ jHeight: 9, jBlockHash: blockHash(9) }],
        blocks: [],
      },
    }))).rejects.toThrow('J_HISTORY_FINALIZED_REORG:10');
    expect(replica.jHistory).toEqual(corruptHistory);
  });

  test('catches up normally after discarding a stale queued observation', async () => {
    const env = createEmptyEnv('j-certified-anchor-stale-then-catch-up');
    const entityState = state();
    entityState.lastFinalizedJHeight = 10;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 8,
      tipBlockHash: blockHash(8),
      headers: [{ jHeight: 8, jBlockHash: blockHash(8) }],
      blocks: [],
    });
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
      jHistory: localHistory,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 9,
        tipBlockHash: blockHash(9),
        headers: [{ jHeight: 9, jBlockHash: blockHash(9) }],
        blocks: [],
      },
    }));
    await applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 12,
        tipBlockHash: blockHash(12),
        headers: [
          { jHeight: 10, jBlockHash: blockHash(10) },
          { jHeight: 11, jBlockHash: blockHash(11) },
          { jHeight: 12, jBlockHash: blockHash(12) },
        ],
        blocks: [],
      },
    }));

    expect(replica.jHistory?.scannedThroughHeight).toBe(12);
    expect(replica.jHistory?.contiguousThroughHeight).toBe(12);
    expect(replica.jHistory?.blockHashes.get(10)).toBe(blockHash(10));
  });

  test('does not retain or consult historical local headers below the current anchor', async () => {
    const env = createEmptyEnv('j-certified-prefix-authority');
    const entityState = state();
    const finalizedEvent = eventBlock(7, '7');
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalizedEvent.jHeight,
      jBlockHash: finalizedEvent.jBlockHash,
      eventsHash: finalizedEvent.eventsHash,
      events: structuredClone(finalizedEvent.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [finalizedEvent]),
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const replica: EntityReplica = {
      entityId,
      signerId: leaderId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: true,
    };
    env.state.eReplicas.set(`${entityId}:${leaderId}`, replica);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId,
        signerId: leaderId,
        jurisdictionRef,
        scannedThroughHeight: 12,
        tipBlockHash: blockHash(12),
        headers: [{ jHeight: 7, jBlockHash: `0x${'cc'.repeat(32)}` }],
        blocks: [],
      },
    }))).resolves.toBeDefined();
    expect([...replica.jHistory!.blockHashes.keys()].sort((left, right) => left - right))
      .toEqual([10, 12]);
  });

  test('uses the current certified root without reconstructing it from display history', () => {
    const entityState = state();
    const finalizedEvent = eventBlock(7, '7');
    const laterEvent = eventBlock(12, '12');
    const corruptRoot = `0x${'ff'.repeat(32)}`;
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalizedEvent.jHeight,
      jBlockHash: finalizedEvent.jBlockHash,
      eventsHash: finalizedEvent.eventsHash,
      events: structuredClone(finalizedEvent.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: corruptRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const blocks = [{
      blockNumber: laterEvent.jHeight,
      blockHash: laterEvent.jBlockHash,
      eventsHash: laterEvent.eventsHash,
      events: structuredClone(laterEvent.events),
    }];

    expect(reconcileJEventRangeWithFinalizedState(entityState, {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 10,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      eventHistoryRoot: foldJHistoryRoot(corruptRoot, [laterEvent]),
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
      blocks,
      signature: '0xsig',
      observedAt: 12,
    })).toEqual(expect.objectContaining({
      kind: 'suffix',
      baseHeight: 10,
      scannedThroughHeight: 12,
    }));
  });

  test('requires certified finality once Entity state advances past its registration baseline', () => {
    const entityState = state();
    entityState.config.jurisdiction!.entityProviderDeploymentBlock = 91;
    entityState.lastFinalizedJHeight = 90;

    expect(reconcileJEventRangeWithFinalizedState(entityState, {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 90,
      scannedThroughHeight: 91,
      tipBlockHash: blockHash(91),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
      blocks: [],
      signature: '0xsig',
      observedAt: 91,
    })).toEqual(expect.objectContaining({ kind: 'suffix', baseHeight: 90 }));

    entityState.lastFinalizedJHeight = 91;
    expect(() => reconcileJEventRangeWithFinalizedState(entityState, {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 91,
      scannedThroughHeight: 92,
      tipBlockHash: blockHash(92),
      eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
      blocks: [],
      signature: '0xsig',
      observedAt: 92,
    })).toThrow('J_HISTORY_FINALITY_MISSING');
  });

  test('propagates certified-history corruption instead of classifying it as a proposer mismatch', async () => {
    const env = createEmptyEnv('j-certified-corruption-fatal');
    const activeLeaderId = deriveSignerAddressSync(env.runtimeSeed!, 'corruption-proposer').toLowerCase();
    registerSignerKey(env, activeLeaderId, deriveSignerKeySync(env.runtimeSeed!, 'corruption-proposer'));
    const entityState = state();
    entityState.config.validators = [activeLeaderId, validatorId];
    entityState.config.shares = { [activeLeaderId]: 1n, [validatorId]: 1n };
    const finalizedEvent = eventBlock(7, '7');
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalizedEvent.jHeight,
      jBlockHash: finalizedEvent.jBlockHash,
      eventsHash: finalizedEvent.eventsHash,
      events: structuredClone(finalizedEvent.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: activeLeaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: '0xinvalid',
      proposerSignerId: activeLeaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const replica: EntityReplica = {
      entityId,
      signerId: validatorId,
      entityEncPubKey: '',
      state: entityState,
      mempool: [],
      isProposer: false,
    };
    const tx = {
      type: 'j_event' as const,
      data: {
        from: activeLeaderId,
        jurisdictionRef,
        baseHeight: 10,
        scannedThroughHeight: 11,
        tipBlockHash: blockHash(11),
        eventHistoryRoot: `0x${'aa'.repeat(32)}`,
        rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
        blocks: [],
        signature: '0xsig',
        observedAt: 11,
      },
    };
    const proposalHeight = entityState.height + 1;
    const stateRoot = `0x${'00'.repeat(32)}`;
    const authorityRoot = `0x${'00'.repeat(32)}`;
    const entityContext = {
      version: 1 as const,
      proposerReplicaId: `${entityState.entityId}:${activeLeaderId}`,
      entityId: entityState.entityId,
      proposerSignerId: activeLeaderId,
      parentFrameHash: previousFrameHash,
      height: proposalHeight,
      gossipProfiles: [],
      peerAssertions: [],
      htlc: { version: 1 as const, entries: [], originated: [] },
    };
    const frameHash = createEntityFrameHashFromStateRoot(
      previousFrameHash,
      proposalHeight,
      entityState.timestamp,
      [tx],
      [],
      entityState.entityId,
      stateRoot,
      authorityRoot,
      entityContext,
    );

    const failure = await applyEntityInput(env, replica, {
      entityId,
      signerId: validatorId,
      proposedFrame: {
        height: proposalHeight,
        parentFrameHash: previousFrameHash,
        stateRoot,
        authorityRoot,
        timestamp: entityState.timestamp,
        entityContext,
        txs: [tx],
        events: [],
        hash: frameHash,
        leader: { proposerSignerId: activeLeaderId, view: 0 },
        hashesToSign: buildEntityHashesToSign(entityState.entityId, proposalHeight, frameHash),
        collectedSigs: new Map([[activeLeaderId, [
          signAccountFrame(env, activeLeaderId, hashEntityFrameCertificate(entityState.entityId, proposalHeight, frameHash)),
        ]]]),
      },
    }).then(() => null, (error: unknown) => error);
    // The classifier branches on the typed disposition, never on message text.
    expect(failure).toBeInstanceOf(FailureDispositionError);
    expect(failure).toMatchObject({ disposition: 'halt_runtime', code: 'J_HISTORY_FINALITY_ROOT_CORRUPTION' });
    expect(replica.lockedFrame).toBeUndefined();
  });

  test('rebases a matching crossing range and exposes only the suffix after the certified head', () => {
    const entityState = state();
    const first = eventBlock(7, '7');
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: first.jHeight,
      jBlockHash: first.jBlockHash,
      eventsHash: first.eventsHash,
      events: structuredClone(first.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [first]),
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const later = eventBlock(12, '12');
    const crossingBlocks = [first, later].map((block) => ({
      blockNumber: block.jHeight,
      blockHash: block.jBlockHash,
      eventsHash: block.eventsHash,
      events: structuredClone(block.events),
    }));
    const crossing = {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 0,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [first, later]),
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, crossingBlocks),
      blocks: crossingBlocks,
      signature: '0xsig',
      observedAt: 12,
    };

    expect(reconcileJEventRangeWithFinalizedState(entityState, crossing)).toEqual({
      kind: 'suffix',
      baseHeight: 10,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      eventHistoryRoot: foldJHistoryRoot(entityState.jHistoryFinality.eventHistoryRoot, [later]),
      blocks: [crossingBlocks[1]],
    });

    const blocks = [{
      blockNumber: later.jHeight,
      blockHash: later.jBlockHash,
      eventsHash: later.eventsHash,
      events: structuredClone(later.events),
    }];
    const exact = {
      ...crossing,
      baseHeight: 10,
      eventHistoryRoot: foldJHistoryRoot(entityState.jHistoryFinality.eventHistoryRoot, [later]),
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
      blocks,
    };
    expect(reconcileJEventRangeWithFinalizedState(entityState, exact))
      .toEqual(expect.objectContaining({ kind: 'suffix', baseHeight: 10, blocks }));
    expect(() => reconcileJEventRangeWithFinalizedState(entityState, {
      ...exact,
      baseHeight: 11,
    })).toThrow('J_RANGE_BASE_HEIGHT_AHEAD:11:10');
    expect(() => reconcileJEventRangeWithFinalizedState(entityState, {
      ...exact,
      eventHistoryRoot: `0x${'cc'.repeat(32)}`,
    })).toThrow('J_RANGE_HISTORY_ROOT_MISMATCH');
  });

  test('treats a fully finalized matching range as an idempotent no-op', () => {
    const entityState = state();
    const finalized = eventBlock(7, '7');
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalized.jHeight,
      jBlockHash: finalized.jBlockHash,
      eventsHash: finalized.eventsHash,
      events: structuredClone(finalized.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [finalized]),
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const blocks = [{
      blockNumber: finalized.jHeight,
      blockHash: finalized.jBlockHash,
      eventsHash: finalized.eventsHash,
      events: structuredClone(finalized.events),
    }];
    const result = reconcileJEventRangeWithFinalizedState(entityState, {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 0,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: entityState.jHistoryFinality.eventHistoryRoot,
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
      blocks,
      signature: '0xsig',
      observedAt: 10,
    });

    expect(result).toEqual({ kind: 'noop' });
    expect(reconcileJEventRangeWithFinalizedState(entityState, {
      from: leaderId,
      jurisdictionRef,
      baseHeight: 0,
      scannedThroughHeight: 7,
      tipBlockHash: `0x${'ab'.repeat(32)}`,
      eventHistoryRoot: entityState.jHistoryFinality!.eventHistoryRoot,
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, blocks),
      blocks,
      signature: '0xsig',
      observedAt: 7,
    })).toEqual({ kind: 'noop' });
  });

  test('does not use a historical display block as validator authority', () => {
    const entityState = state();
    const finalized = eventBlock(7, '7');
    const eventHistoryRoot = foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [finalized]);
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalized.jHeight,
      jBlockHash: finalized.jBlockHash,
      eventsHash: finalized.eventsHash,
      events: structuredClone(finalized.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const localHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      headers: [{ jHeight: 7, jBlockHash: `0x${'cc'.repeat(32)}` }],
      blocks: [],
    });

    expect(getValidatorJExpectedBlockHash(entityState, localHistory, 7)).toBeNull();
  });

  test('treats every fully stale empty range as an idempotent no-op', () => {
    const entityState = state();
    const finalized = eventBlock(7, '7');
    const eventHistoryRoot = foldJHistoryRoot(EMPTY_J_HISTORY_ROOT, [finalized]);
    entityState.lastFinalizedJHeight = 10;
    entityState.jBlockChain = [{
      jurisdictionRef,
      jHeight: finalized.jHeight,
      jBlockHash: finalized.jBlockHash,
      eventsHash: finalized.eventsHash,
      events: structuredClone(finalized.events),
      finalizedAt: entityState.timestamp,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
    }];
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 8,
      finalizedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };
    const range = (height: number, tipBlockHash: string) => ({
      from: leaderId,
      jurisdictionRef,
      baseHeight: 7,
      scannedThroughHeight: height,
      tipBlockHash,
      eventHistoryRoot,
      rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
      blocks: [],
      signature: '0xsig',
      observedAt: height,
    });

    expect(reconcileJEventRangeWithFinalizedState(entityState, range(8, blockHash(8))))
      .toEqual({ kind: 'noop' });
    expect(reconcileJEventRangeWithFinalizedState(
      entityState,
      range(8, `0x${'cc'.repeat(32)}`),
    )).toEqual({ kind: 'noop' });
    expect(reconcileJEventRangeWithFinalizedState(entityState, range(9, blockHash(9))))
      .toEqual({ kind: 'noop' });
  });

  test('does not retain old range tips after advancing the current head', async () => {
    const env = createEmptyEnv('j-range-tip-anchor-history');
    const signerId = deriveSignerAddressSync(env.runtimeSeed!, 'range-tip-proposer').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, 'range-tip-proposer'));
    let entityState = state();
    entityState.config = {
      ...entityState.config,
      threshold: 1n,
      validators: [signerId],
      shares: { [signerId]: 1n },
      jurisdiction: {
        ...entityState.config.jurisdiction!,
        entityProviderAddress: `0x${'aa'.repeat(20)}`,
      },
    };
    const signedRange = (baseHeight: number, scannedThroughHeight: number) => {
      const unsigned = {
        jurisdictionRef,
        baseHeight,
        scannedThroughHeight,
        tipBlockHash: blockHash(scannedThroughHeight),
        eventHistoryRoot: EMPTY_J_HISTORY_ROOT,
        rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
        blocks: [],
      };
      return {
        from: signerId,
        ...unsigned,
        signature: signAccountFrame(env, signerId, computeJEventRangeDigest(jurisdictionRef, {
          entityId,
          signerId,
          ...unsigned,
        })),
        observedAt: scannedThroughHeight,
      };
    };
    const firstRange = signedRange(0, 8);
    entityState = (await applyJEvent(entityState, firstRange, env)).newState;
    entityState = (await applyJEvent(entityState, signedRange(8, 10), env)).newState;

    expect(entityState.jHistoryFinality).not.toHaveProperty('rangeTipAnchors');
    expect(entityState.jHistoryFinality?.finalizedThroughHeight).toBe(10);
    const duplicate = await applyJEvent(entityState, firstRange, env);
    expect(duplicate.newState).toBe(entityState);
  });

  test('starts history at EntityProvider deployment and orders events by EVM log position', () => {
    expect(getJHistoryRegistrationBaseHeight({ registrationBlock: 91 })).toBe(0);
    expect(getJHistoryRegistrationBaseHeight({ entityProviderDeploymentBlock: 91 })).toBe(90);
    expect(getJHistoryRegistrationBaseHeight({ entityProviderDeploymentBlock: 1 })).toBe(0);

    const later = { ...reserveEvent(12, '5'), logIndex: 42 };
    const earlier = { ...reserveEvent(12, '7'), logIndex: 41 };
    const canonicalHash = canonicalJurisdictionEventsHash([earlier, later]);

    expect(canonicalJurisdictionEventsHash([later, earlier])).toBe(canonicalHash);
    expect(() => canonicalJurisdictionEventsHash([
      earlier,
      { type: 'UnknownConsensusEvent', data: {} } as never,
    ])).toThrow('JURISDICTION_EVENT_INVALID:1');
    expect([later, earlier].sort(compareCanonicalJurisdictionEvents)).toEqual([earlier, later]);
  });

  test('reads the current certified root without consulting display history', () => {
    const entityState = state();
    const finalizedBlocks = [];
    let prefixRoot = EMPTY_J_HISTORY_ROOT;
    for (let height = 1; height <= 256; height += 1) {
      const block = eventBlock(height, String(height));
      prefixRoot = foldJHistoryRoot(prefixRoot, [block]);
      finalizedBlocks.push({
        jurisdictionRef,
        jHeight: block.jHeight,
        jBlockHash: block.jBlockHash,
        eventsHash: block.eventsHash,
        events: structuredClone(block.events),
        finalizedAt: entityState.timestamp,
        proposerSignerId: leaderId,
        proposerSignature: '0xsig',
      });
    }
    entityState.lastFinalizedJHeight = 256;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 256,
      tipBlockHash: blockHash(256),
      eventHistoryRoot: prefixRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };

    let retainedLeafReads = 0;
    entityState.jBlockChain = finalizedBlocks.map((block) => new Proxy(block, {
      get(target, property, receiver) {
        if ([
          'jHeight',
          'jBlockHash',
          'eventsHash',
          'jurisdictionRef',
        ].includes(String(property))) retainedLeafReads += 1;
        return Reflect.get(target, property, receiver);
      },
    }));

    expect(finalizedJHistoryRoot(entityState)).toBe(prefixRoot);
    expect(retainedLeafReads).toBe(0);
  });

  test('validates only the certified anchor and retains no display-history authority', () => {
    const entityState = state();
    let prefixRoot = EMPTY_J_HISTORY_ROOT;
    for (const height of [1, 2, 3]) prefixRoot = foldJHistoryRoot(prefixRoot, [eventBlock(height, String(height))]);
    entityState.lastFinalizedJHeight = 3;
    entityState.jHistoryFinality = {
      jurisdictionRef,
      baseHeight: 0,
      finalizedThroughHeight: 3,
      tipBlockHash: blockHash(3),
      eventHistoryRoot: prefixRoot,
      proposerSignerId: leaderId,
      proposerSignature: '0xsig',
      entityHeight: entityState.height,
    };

    const haltCode = (): string | null => {
      try {
        assertCertifiedJHistoryIntegrity(entityState);
        return null;
      } catch (error) {
        if (!(error instanceof FailureDispositionError) || error.disposition !== 'halt_runtime') throw error;
        return error.code;
      }
    };
    expect(haltCode()).toBeNull();
    expect(entityState.jBlockChain).toBeUndefined();
    entityState.jHistoryFinality.tipBlockHash = 'invalid';
    expect(haltCode()).toBe('J_HISTORY_FINALITY_HASH_CORRUPTION');
    entityState.jHistoryFinality.tipBlockHash = blockHash(3);
    entityState.jHistoryFinality.eventHistoryRoot = 'invalid';
    expect(haltCode()).toBe('J_HISTORY_FINALITY_ROOT_CORRUPTION');
    entityState.jHistoryFinality.eventHistoryRoot = prefixRoot;
    entityState.lastFinalizedJHeight = 2;
    expect(haltCode()).toBe('J_HISTORY_FINALITY_HEIGHT_CORRUPTION');
  });
});
