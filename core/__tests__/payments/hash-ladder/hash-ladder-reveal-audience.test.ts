import { expect, test } from 'bun:test';

import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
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
const [SOURCE_DEADLINE, TARGET_DEADLINE] = [4_600, 8_200];
const HEAD = 40;

const reveal = (deadline: bigint, fillRatio: number, logIndex = 0): JEventIngress => ({
  name: 'HashLadderRevealRegistered',
  args: { ladderHash, deadline, fillRatio: BigInt(fillRatio), fullSecret: word(0), reveals: [1, 2, 3, 4].map(word) },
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
    sourcePull: { ...ladder, deadline: SOURCE_DEADLINE }, targetPull: { ...ladder, deadline: TARGET_DEADLINE },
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

for (const [leg, deadline] of [['source', SOURCE_DEADLINE], ['target', TARGET_DEADLINE]] as const) {
  test(`validators that read a ${leg} reveal before and after the frame with its route finalize one history`, () => {
    const { envs, validators, route, state, read, attest } = sharedUser(leg);
    const heads = new Map(envs.map((env, index) => {
      const observed = read(env, validators[index]!, index === 0 ? [route] : [], [reveal(BigInt(deadline), 1)]);
      return [validators[index]!, attest(env, observed)];
    }));
    expect(selectHighestWeightedCommonJPrefix(state([route]), heads)?.claim.scannedThroughHeight).toBe(HEAD);
  });
}

test('a deadline that fits no Pull is not even an event: nobody can stop a watcher with it', () => {
  const { envs: [env], validators: [signerId], route, read } = sharedUser('target');
  const strange = [2n ** 53n, 2n ** 64n + BigInt(TARGET_DEADLINE), 2n ** 256n - 1n].map(deadline => reveal(deadline, 0xffff));
  expect(read(env!, signerId!, [route], strange).blocks).toEqual([]);
});

test('a slot that takes every ratio in one block reaches an Entity once, with its last reveal', () => {
  const { envs: [env], validators: [signerId], route, read, attest } = sharedUser('target');
  const raises = Array.from({ length: 0xffff }, (_, index) => reveal(BigInt(TARGET_DEADLINE), index + 1, index + 1));
  const observed = read(env!, signerId!, [route], [reveal(BigInt(SOURCE_DEADLINE), 0x0fff), ...raises]);
  // Half of these events fill a frame, and a block that does not fit into one stops the Entity for good.
  expect(attest(env!, observed).scannedThroughHeight).toBe(HEAD);
  const seen = observed.blocks.flatMap(block => block.events).map(event =>
    event.type === 'HashLadderRevealRegistered' ? [event.data.deadline, event.data.fillRatio, event.logIndex] : []);
  expect(seen).toEqual([[SOURCE_DEADLINE, 0x0fff, 0], [TARGET_DEADLINE, 0xffff, 0xffff]]);
});
