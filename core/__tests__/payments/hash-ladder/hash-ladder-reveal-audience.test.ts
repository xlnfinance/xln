import { expect, test } from 'bun:test';
import { AbiCoder, keccak256 } from 'ethers';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { encodeInt512 } from '../../../protocol/crypto/abi-money';
import { PROOF_BODY_ABI } from '../../../protocol/dispute/proof-body';
import { generateLazyEntityId } from '../../../entity/factory';
import type { EntityReplica, EntityState } from '../../../entity/types';
import { buildJEventObservationInput } from '../../../jurisdiction/adapter/events/event-observation';
import type { JEventIngress } from '../../../jurisdiction/adapter/types';
import { EMPTY_J_HISTORY_ROOT } from '../../../jurisdiction/machine/history-consensus';
import {
  buildLocalJPrefixAttestation, selectHighestWeightedCommonJPrefix,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { recordValidatorJHistory } from '../../../jurisdiction/machine/local-history';
import { ladderHashForPull } from '../../../protocol/htlc/registry-slot';
import { createEmptyEnv } from '../../../runtime';
import type { RuntimeReplica, RuntimeTx } from '../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { entity, jref, makeJurisdiction, makeState } from '../../helpers/cross-j';

/**
 * Anyone writes the reveal registry, and every validator reads the chain at its own moment. An Entity finalizes only the
 * history that its validators have in common, so who reads a reveal has to follow from the chain alone.
 */
const home = { ...makeJurisdiction('home', 1, '92', '97'), registrationBlock: 10 };
const away = makeJurisdiction('away', 2, '92', '97');
const word = (value: number): string => `0x${value.toString(16).padStart(64, '0')}`;
const ladder = { fullHash: word(0x73), partialRoot: word(0x74) };
const ladderHash = ladderHashForPull(ladder);
const otherHash = ladderHashForPull({ ...ladder, partialRoot: word(0x75) });
const RAISED_AT = 4_600;
const HEAD = 40;

const reveal = (fillRatio: number, logIndex = 0, slot = ladderHash): JEventIngress => ({
  name: 'HashLadderRevealRegistered',
  args: { ladderHash: slot, raisedAt: BigInt(RAISED_AT), fillRatio: BigInt(fillRatio), fullSecret: word(0), reveals: [1, 2, 3, 4].map(word) },
  blockNumber: 11, blockHash: word(11), transactionHash: word(0x72), logIndex,
});

/** The user of one leg of a swap, whose Entity has two validators on two devices. */
const sharedUser = (leg: 'source' | 'target') => {
  const envs = ['one', 'two'].map(device => createEmptyEnv(`reveal-audience-${device}`));
  const validators = envs.map(env => {
    const signerId = deriveSignerAddressSync(env.runtimeSeed!, '1').toLowerCase();
    registerSignerKey(env, signerId, deriveSignerKeySync(env.runtimeSeed!, '1'));
    return signerId;
  });
  const [entityId, hub] = [generateLazyEntityId(validators, 2n).toLowerCase(), entity('67')];
  const [sourceStack, targetStack] = (leg === 'source' ? [home, away] : [away, home]).map(jref);
  const [sourceUser, targetUser] = leg === 'source' ? [entityId, entity('68')] : [entity('68'), entityId];
  const route = {
    source: { jurisdiction: sourceStack, entityId: sourceUser, counterpartyEntityId: hub },
    target: { jurisdiction: targetStack, entityId: hub, counterpartyEntityId: targetUser },
    sourcePull: ladder, targetPull: ladder,
  } as unknown as CrossJurisdictionSwapRoute;
  const state = (routes: CrossJurisdictionSwapRoute[]): EntityState => {
    const own = makeState(entityId, validators[0]!, home, hub);
    return {
      ...own,
      config: {
        ...own.config, threshold: 2n, validators, shares: Object.fromEntries(validators.map(validator => [validator, 1n])),
      },
      lastFinalizedJHeight: 10,
      jHistoryFinality: {
        jurisdictionRef: jref(home), baseHeight: 0, finalizedThroughHeight: 10, tipBlockHash: word(10),
        eventHistoryRoot: EMPTY_J_HISTORY_ROOT, proposerSignerId: validators[0]!, proposerSignature: '0xgenesis',
        entityHeight: 0,
      },
      crossJurisdictionSwaps: new Map(routes.map(stored => ['order', stored])),
    };
  };
  /** What a validator observes in block 11 while its last committed frame left these routes. */
  const read = (env: RuntimeReplica, signerId: string, routes: CrossJurisdictionSwapRoute[], events: JEventIngress[]) => {
    const replica: EntityReplica = {
      entityId, signerId, state: state(routes), mempool: [], isProposer: signerId === validators[0],
    };
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica);
    const observed = buildJEventObservationInput(env, events, { blockNumber: 11, blockHash: word(11), adapterLabel: 'test' });
    const range = observed?.input.runtimeTxs[0] as Extract<RuntimeTx, { type: 'observeJRange' }> | undefined;
    return { replica, blocks: range?.data.blocks ?? [] };
  };
  /** Its signed claim about the chain, long after that block. The frame that opened the route is committed by then. */
  const attest = (env: RuntimeReplica, { replica, blocks }: ReturnType<typeof read>) => {
    replica.state = state([route]);
    replica.jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef: jref(home), scannedThroughHeight: HEAD, tipBlockHash: word(HEAD),
      headers: Array.from({ length: HEAD - 9 }, (_, index) => ({ jHeight: 10 + index, jBlockHash: word(10 + index) })),
      blocks,
    }, replica.state);
    return buildLocalJPrefixAttestation(env, replica)!;
  };
  return { envs, validators, route, state, read, attest };
};

for (const leg of ['source', 'target'] as const) {
  test(`validators that read a ${leg} reveal before and after the frame with its route finalize one history`, () => {
    const { envs, validators, route, state, read, attest } = sharedUser(leg);
    const heads = new Map(envs.map((env, index) => {
      const observed = read(env, validators[index]!, index === 0 ? [route] : [], [reveal(1)]);
      return [validators[index]!, attest(env, observed)];
    }));
    expect(selectHighestWeightedCommonJPrefix(state([route]), heads)?.claim.scannedThroughHeight).toBe(HEAD);
  });
}

test('a slot that takes every ratio in one block reaches an Entity at most twice, with its last partial and full reveals', () => {
  const { envs: [env], validators: [signerId], route, read, attest } = sharedUser('target');
  const raises = Array.from({ length: 0xffff }, (_, index) => reveal(index + 1, index + 1));
  const observed = read(env!, signerId!, [route], [reveal(0x0fff, 0, otherHash), ...raises]);
  // Half of these events fill a frame, and a block that does not fit into one stops the Entity for good.
  expect(attest(env!, observed).scannedThroughHeight).toBe(HEAD);
  const seen = observed.blocks.flatMap(block => block.events).map(event =>
    event.type === 'HashLadderRevealRegistered' ? [event.data.ladderHash, event.data.fillRatio, event.logIndex] : []);
  expect(seen).toEqual([[otherHash, 0x0fff, 0], [ladderHash, 0xfffe, 0xfffe], [ladderHash, 0xffff, 0xffff]]);
});

test('a same-segment partial reveal before a full reveal preserves both channels in log order', () => {
  const { envs: [env], validators: [signerId], route, read } = sharedUser('source');
  const observed = read(env!, signerId!, [route], [
    reveal(0x0200, 1),
    reveal(0x0234, 2),
    reveal(0xffff, 3),
  ]);
  const summary = observed.blocks.flatMap(block => block.events).map(event =>
    event.type === 'HashLadderRevealRegistered'
      ? `Reveal:${event.data.fillRatio.toString(16)}@${event.logIndex}`
      : event.type);
  expect(summary).toEqual(['Reveal:234@2', 'Reveal:ffff@3']);
});

test('a DisputeFinalized event splits same-block reveal deduplication so pre- and post-finality ratios both arrive', () => {
  const { envs: [env], validators: [signerId], route, read } = sharedUser('target');
  const entityId = route.target.counterpartyEntityId;
  const counterentity = route.target.entityId;
  const finalProofbody = {
    watchSeed: word(0x44),
    leftResponseSeconds: 10,
    rightResponseSeconds: 10,
    offdeltas: [encodeInt512(5n)],
    tokenIds: [1n],
    transformers: [],
  };
  const bodyHash = keccak256(AbiCoder.defaultAbiCoder().encode([PROOF_BODY_ABI], [finalProofbody]));
  const finalized: JEventIngress = {
    name: 'DisputeFinalized',
    args: {
      sender: entityId,
      counterentity,
      initialNonce: 1n,
      initialProofbodyHash: bodyHash,
      finalProofbodyHash: bodyHash,
      finalizationEvidenceHash: word(0x66),
      finalProofbody,
    },
    blockNumber: 11,
    blockHash: word(11),
    transactionHash: word(0x72),
    logIndex: 3,
    disputeFinalizationEvidence: {
      sender: entityId,
      counterentity,
      initialNonce: '1',
      finalNonce: '2',
      initialProofbodyHash: bodyHash,
      finalProofbodyHash: bodyHash,
      proposerIsLeft: true,
      leftArguments: '0x',
      rightArguments: '0x',
      startedByLeft: true,
      sig: '0x01',
      revealedSecrets: [],
    },
  };
  const observed = read(env!, signerId!, [route], [
    reveal(0x0100, 1),
    reveal(0x0123, 2),
    finalized,
    reveal(0x0200, 4),
    reveal(0x0234, 5),
  ]);
  const summary = observed.blocks.flatMap(block => block.events).map(event =>
    event.type === 'HashLadderRevealRegistered'
      ? `Reveal:${event.data.fillRatio.toString(16)}@${event.logIndex}`
      : event.type);
  expect(summary).toEqual(['Reveal:123@2', 'DisputeFinalized', 'Reveal:234@5']);
});

test('an unrelated DisputeFinalized on a co-hosted Entity never splits another Entity reveal segments or eventsHash', () => {
  const { envs, validators, route, state, attest } = sharedUser('target');
  const targetEntity = route.target.counterpartyEntityId;
  const otherEntity = entity('99');
  const otherPeer = entity('98');
  const finalProofbody = {
    watchSeed: word(0x45),
    leftResponseSeconds: 10,
    rightResponseSeconds: 10,
    offdeltas: [encodeInt512(5n)],
    tokenIds: [1n],
    transformers: [],
  };
  const bodyHash = keccak256(AbiCoder.defaultAbiCoder().encode([PROOF_BODY_ABI], [finalProofbody]));
  const unrelatedFinalized: JEventIngress = {
    name: 'DisputeFinalized',
    args: {
      sender: otherEntity,
      counterentity: otherPeer,
      initialNonce: 1n,
      initialProofbodyHash: bodyHash,
      finalProofbodyHash: bodyHash,
      finalizationEvidenceHash: word(0x67),
      finalProofbody,
    },
    blockNumber: 11,
    blockHash: word(11),
    transactionHash: word(0x73),
    logIndex: 2,
    disputeFinalizationEvidence: {
      sender: otherEntity,
      counterentity: otherPeer,
      initialNonce: '1',
      finalNonce: '2',
      initialProofbodyHash: bodyHash,
      finalProofbodyHash: bodyHash,
      proposerIsLeft: true,
      leftArguments: '0x',
      rightArguments: '0x',
      startedByLeft: true,
      sig: '0x01',
      revealedSecrets: [],
    },
  };
  const observeForTarget = (env: RuntimeReplica, signerId: string, events: JEventIngress[]) => {
    const replica: EntityReplica = {
      entityId: targetEntity, signerId, state: state([route]), mempool: [], isProposer: signerId === validators[0],
    };
    env.state.eReplicas.set(`${targetEntity}:${signerId}`, replica);
    const observed = buildJEventObservationInput(env, events, { blockNumber: 11, blockHash: word(11), adapterLabel: 'test' });
    const tx = observed?.input.runtimeTxs.find((item): item is Extract<RuntimeTx, { type: 'observeJRange' }> =>
      item.type === 'observeJRange' && item.data.entityId === targetEntity);
    return { replica, blocks: tx?.data.blocks ?? [] };
  };
  // Validator 2 co-hosts unrelated Entity X, so its watcher retains DisputeFinalized(X, Y).
  envs[1]!.state.eReplicas.set(`${otherEntity}:${validators[1]!}`, {
    entityId: otherEntity,
    signerId: validators[1]!,
    state: makeState(otherEntity, validators[1]!, home, otherPeer),
    mempool: [],
    isProposer: false,
  } as EntityReplica);
  const obs1 = observeForTarget(envs[0]!, validators[0]!, [reveal(0x0100, 1), reveal(0x0200, 3)]);
  const obs2 = observeForTarget(envs[1]!, validators[1]!, [reveal(0x0100, 1), unrelatedFinalized, reveal(0x0200, 3)]);
  const summarize = (obs: ReturnType<typeof observeForTarget>) => obs.blocks.flatMap(b => b.events).map(e =>
    e.type === 'HashLadderRevealRegistered' ? `Reveal:${e.data.fillRatio.toString(16)}@${e.logIndex}` : e.type);
  expect(summarize(obs1)).toEqual(['Reveal:200@3']);
  expect(summarize(obs2)).toEqual(['Reveal:200@3']);
  expect(obs1.blocks[0]!.eventsHash).toBe(obs2.blocks[0]!.eventsHash);
  const heads = new Map([
    [validators[0]!, attest(envs[0]!, obs1)],
    [validators[1]!, attest(envs[1]!, obs2)],
  ]);
  expect(selectHighestWeightedCommonJPrefix(state([route]), heads)?.claim.scannedThroughHeight).toBe(HEAD);
});
