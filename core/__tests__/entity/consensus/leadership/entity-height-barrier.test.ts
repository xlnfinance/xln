import { describe, expect, test } from 'bun:test';

import { applyEntityHeightDurabilityBarrier } from '../../../../runtime/mempool/entity-height-barrier';
import { mergeEntityInputs } from '../../../../entity/consensus/input/merge';
import { createEmptyEnv } from '../../../../runtime';
import type { EntityReplica, EntityFrame } from '../../../../entity/types';
import type { RoutedEntityInput, RuntimeInput, RuntimeTx } from '../../../../runtime/types';

const signer = (byte: string): string => `0x${byte.repeat(20)}`;
const entity = (byte: string): string => `0x${byte.repeat(32)}`;
const runtimeId = `0x${'cc'.repeat(20)}`;

const certifiedFrame = (height: number, byte: string): EntityFrame => ({
  height,
  parentFrameHash: height === 1 ? 'genesis' : `0x${'10'.repeat(32)}`,
  stateRoot: `0x${'20'.repeat(32)}`,
  authorityRoot: `0x${'30'.repeat(32)}`,
  timestamp: height,
  txs: [],
  events: [],
  hash: `0x${byte.repeat(32)}`,
  leader: { proposerSignerId: signer('11'), view: 0 },
  hashesToSign: [],
  collectedSigs: new Map(),
  hankos: ['0x01'],
});

const installLane = (env: ReturnType<typeof createEmptyEnv>, entityId: string, signerId: string, height: number): void => {
  env.state.eReplicas.set(`${entityId}:${signerId}`, {
    entityId,
    signerId,
    entityEncPubKey: '',
    state: { entityId, height },
  } as unknown as EntityReplica);
};

const input = (entityId: string, signerId: string, height: number, byte: string): RoutedEntityInput => ({
  entityId,
  signerId,
  proposedFrame: certifiedFrame(height, byte),
});

const localCommand = (
  entityId: string,
  signerId: string,
  name: string,
  from?: string,
): RoutedEntityInput => ({
  entityId,
  signerId,
  ...(from ? { from } : {}),
  entityTxs: [{
    type: 'setHubConfig',
    data: { hubName: name, matchingStrategy: 'amount', routingFeePPM: 1, baseFee: 0n, swapTakerFeeBps: 1 },
  } as never],
});

const laneHeights = (inputs: RoutedEntityInput[]): string[] => inputs
  .map(entry => `${entry.entityId}:${entry.proposedFrame!.height}`)
  .sort();

describe('Entity durable-height barrier', () => {
  test('keeps one next certified height per lane without global HOL blocking', () => {
    const env = createEmptyEnv('entity-height-barrier');
    const entityA = entity('aa');
    const entityB = entity('bb');
    const signerA = signer('a1');
    const signerB = signer('b1');
    installLane(env, entityA, signerA, 0);
    installLane(env, entityB, signerB, 7);

    const a1 = input(entityA, signerA, 1, 'a1');
    const a2 = input(entityA, signerA, 2, 'a2');
    const b8 = input(entityB, signerB, 8, 'b8');
    const b9 = input(entityB, signerB, 9, 'b9');
    const runtimeInput: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [a2, b9, a1, b8],
    };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };

    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 77)).toBe(2);
    expect(laneHeights(runtimeInput.entityInputs)).toEqual(laneHeights([a1, b8]));
    expect(laneHeights(mempool.entityInputs)).toEqual(laneHeights([a2, b9]));
    expect(mempool.queuedAt).toBe(77);
  });

  test('defers both atomic siblings when either lane is height-blocked', () => {
    const env = createEmptyEnv('entity-height-atomic-barrier');
    const entityA = entity('aa');
    const entityB = entity('bb');
    const signerA = signer('a1');
    const signerB = signer('b1');
    installLane(env, entityA, signerA, 0);
    installLane(env, entityB, signerB, 0);

    const a1 = input(entityA, signerA, 1, 'a1');
    const a2 = input(entityA, signerA, 2, 'a2');
    const marker = { phase: 'proposal' as const, pairKey: 'height-pair' };
    const sourceRuntimeFrame = { height: 12, timestamp: 77 };
    const later: RoutedEntityInput = {
      entityId: entityB, signerId: signerB, from: signer('cc'), sourceRuntimeFrame,
      entityTxs: [{ type: 'accountInput', data: { kind: 'ack', fromEntityId: entity('c1') } } as never],
    };
    const b1: RoutedEntityInput = { ...later, atomicCrossJurisdictionPair: marker };
    Object.assign(a2, { from: signer('cc'), sourceRuntimeFrame, atomicCrossJurisdictionPair: marker });
    // The sender's later work for the free leg's Account must not overtake that leg.
    const runtimeInput: RuntimeInput = { runtimeTxs: [], entityInputs: [a1, a2, b1, later] };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };

    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 77)).toBe(3);
    expect(runtimeInput.entityInputs).toEqual([a1]);
    expect(mempool.entityInputs).toEqual([a2, b1, later]);
  });

  test('startup batch: unmerged local command + loopback commit in one frame and lose no work', () => {
    const env = createEmptyEnv('entity-height-startup-batch');
    env.runtimeId = runtimeId;
    const entityId = entity('bf');
    const signerId = signer('a3');
    installLane(env, entityId, signerId, 0);

    const hubConfig = localCommand(entityId, signerId, 'H1');
    const loopback = localCommand(entityId, signerId, 'loopback-profile', runtimeId);
    const followUp = localCommand(entityId, signerId, 'H1-follow');
    const emptyWake: RoutedEntityInput = { entityId, signerId, entityTxs: [] };

    expect(mergeEntityInputs([hubConfig, loopback, followUp, emptyWake])).toHaveLength(3);

    const runtimeInput: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [hubConfig, loopback, followUp, emptyWake],
    };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };

    // Plain inputs commit sequential heights inside one Runtime frame; each
    // commit is recorded per height in the WAL, so nothing waits.
    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 11)).toBe(0);
    expect(runtimeInput.entityInputs).toEqual([hubConfig, loopback, followUp, emptyWake]);
    expect(mempool.entityInputs).toEqual([]);
  });

  test('keeps an empty consensus wake beside a local command', () => {
    const env = createEmptyEnv('entity-height-empty-wake');
    const entityId = entity('bf');
    const signerId = signer('a3');
    installLane(env, entityId, signerId, 1);
    const hubConfig = localCommand(entityId, signerId, 'H1');
    const emptyWake: RoutedEntityInput = { entityId, signerId, entityTxs: [] };
    expect(mergeEntityInputs([hubConfig, emptyWake])).toHaveLength(2);

    const forward: RuntimeInput = { runtimeTxs: [], entityInputs: [hubConfig, emptyWake] };
    const forwardMempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, forward, forwardMempool, 11)).toBe(0);
    expect(forward.entityInputs).toEqual([hubConfig, emptyWake]);
    expect(forwardMempool.entityInputs).toEqual([]);

    const reverse: RuntimeInput = { runtimeTxs: [], entityInputs: [emptyWake, hubConfig] };
    const reverseMempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, reverse, reverseMempool, 11)).toBe(0);
    expect(reverse.entityInputs).toEqual([emptyWake, hubConfig]);
    expect(reverseMempool.entityInputs).toEqual([]);
  });

  test('applies J-prefix and leader continuations together with a following command', () => {
    const env = createEmptyEnv('entity-height-consensus-continuation');
    const entityId = entity('bd');
    const signerId = signer('a4');
    installLane(env, entityId, signerId, 2);
    const command = localCommand(entityId, signerId, 'next');
    const continuations: RoutedEntityInput[] = [
      {
        entityId,
        signerId,
        jPrefixAttestations: new Map([[signerId, {
          version: 1,
          entityId,
          targetEntityHeight: 3,
          parentFrameHash: `0x${'10'.repeat(32)}`,
          validatorId: signerId,
          jurisdictionRef: 'stack:31337:test',
          baseHeight: 0,
          scannedThroughHeight: 0,
          tipBlockHash: `0x${'11'.repeat(32)}`,
          eventHistoryRoot: `0x${'12'.repeat(32)}`,
          rangeHash: `0x${'13'.repeat(32)}`,
          headers: [],
          blocks: [],
          signature: `0x${'14'.repeat(65)}`,
        }]]),
      },
      {
        entityId,
        signerId,
        leaderTimeoutVote: {
          entityId,
          targetHeight: 3,
          previousFrameHash: `0x${'20'.repeat(32)}`,
          fromView: 0,
          toView: 1,
          previousLeaderId: signerId,
          nextLeaderId: signer('a5'),
          voterId: signerId,
          signature: `0x${'21'.repeat(65)}`,
        },
      },
    ];

    for (const continuation of continuations) {
      const runtimeInput: RuntimeInput = { runtimeTxs: [], entityInputs: [continuation, command] };
      const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
      expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 11)).toBe(0);
      expect(runtimeInput.entityInputs).toEqual([continuation, command]);
      expect(mempool.entityInputs).toEqual([]);
    }
  });

  test('keeps adjacent same-from txs that merge into one Entity frame', () => {
    const env = createEmptyEnv('entity-height-same-from-merge');
    const entityId = entity('aa');
    const signerId = signer('a1');
    installLane(env, entityId, signerId, 0);
    const first = localCommand(entityId, signerId, 'one');
    const second = localCommand(entityId, signerId, 'two');
    expect(mergeEntityInputs([first, second])).toHaveLength(1);

    const runtimeInput: RuntimeInput = { runtimeTxs: [], entityInputs: [first, second] };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 11)).toBe(0);
    expect(runtimeInput.entityInputs).toEqual([first, second]);
  });

  test('defers a conflicting scheduler snapshot without separating ordinary commands', () => {
    const env = createEmptyEnv('entity-height-scheduler-snapshot');
    const entityId = entity('ac');
    const signerId = signer('a2');
    installLane(env, entityId, signerId, 4);
    const wake = (dueAt: number): RoutedEntityInput => ({
      entityId,
      signerId,
      entityTxs: [{
        type: 'scheduledWake',
        data: {
          version: 1,
          proposerSignerId: signerId,
          dueAt,
          jobs: [{ kind: 'hook', id: `hook-${dueAt}`, dueAt }],
        },
      }],
    });
    const firstWake = wake(10);
    const command = localCommand(entityId, signerId, 'after-wake');
    const laterWake = wake(11);
    const runtimeInput: RuntimeInput = {
      runtimeTxs: [],
      entityInputs: [firstWake, command, laterWake],
    };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };

    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 12)).toBe(1);
    expect(runtimeInput.entityInputs).toEqual([firstWake, command]);
    expect(mergeEntityInputs(runtimeInput.entityInputs)).toHaveLength(1);
    expect(mempool.entityInputs).toEqual([laterWake]);
  });

  test('keeps same-frame importReplica + two unmerged entity txs before the replica exists', () => {
    const env = createEmptyEnv('entity-height-import-replica-batch');
    const entityId = entity('d1');
    const signerId = signer('55');
    const importReplica = {
      type: 'importReplica',
      entityId,
      signerId,
      data: {
        config: { mode: 'proposer-based', threshold: 1n, validators: [signerId] },
        isProposer: true,
        entitySeed: `0x${'ab'.repeat(64)}`,
      },
    } as RuntimeTx;
    const hubConfig = localCommand(entityId, signerId, 'H2');
    const loopback = localCommand(entityId, signerId, 'loopback-profile', runtimeId);
    expect(mergeEntityInputs([hubConfig, loopback])).toHaveLength(2);

    const runtimeInput: RuntimeInput = {
      runtimeTxs: [importReplica],
      entityInputs: [hubConfig, loopback],
    };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 11)).toBe(0);
    expect(runtimeInput.entityInputs).toEqual([hubConfig, loopback]);
    expect(mempool.entityInputs).toEqual([]);
  });

  test('keeps one certificate height per lane while plain inputs from many sources pass', () => {
    const env = createEmptyEnv('entity-height-plain-fanin');
    const entityId = entity('ee');
    const signerId = signer('e1');
    installLane(env, entityId, signerId, 5);
    const remote = (byte: string): RoutedEntityInput => localCommand(entityId, signerId, byte, signer(byte));
    const plain = [remote('01'), remote('02'), remote('03'), remote('04')];
    const runtimeInput: RuntimeInput = { runtimeTxs: [], entityInputs: [...plain] };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, runtimeInput, mempool, 11)).toBe(0);
    expect(runtimeInput.entityInputs).toEqual(plain);

    const p6 = input(entityId, signerId, 6, 'c6');
    const p7 = input(entityId, signerId, 7, 'c7');
    const certified: RuntimeInput = { runtimeTxs: [], entityInputs: [p7, p6] };
    const certifiedMempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, certified, certifiedMempool, 11)).toBe(1);
    expect(certified.entityInputs).toEqual([p6]);
    expect(certifiedMempool.entityInputs).toEqual([p7]);
  });

  test('work for the Accounts of an answered cross-market pair waits for the next frame, in order', () => {
    const env = createEmptyEnv('entity-pair-barrier');
    const [hub, other] = [entity('aa'), entity('bb')];
    const hubSigner = signer('a1');
    for (const id of [hub, other]) installLane(env, id, hubSigner, 0);
    const [user, stranger] = [entity('c1'), entity('c2')];
    const from = (entityId: string, senders: string[], runtime = runtimeId, pairKey?: string, phase = 'ack'): RoutedEntityInput => ({
      entityId, signerId: hubSigner, from: runtime, sourceRuntimeFrame: { height: 1, timestamp: 1 },
      entityTxs: senders.map(fromEntityId => ({ type: 'accountInput', data: { kind: 'ack', fromEntityId } } as never)),
      ...(pairKey ? { atomicCrossJurisdictionPair: { phase, pairKey } as never } : {}),
    });
    const earlier = from(hub, [user]);
    const pair = [from(other, [user], runtimeId, 'first'), from(hub, [user], runtimeId, 'first')];
    const successor = from(hub, [stranger, user]);
    const behindSuccessor = from(hub, [stranger]);
    const unrelated = from(other, [stranger]);
    const otherRuntime = from(hub, [user], `0x${'dd'.repeat(20)}`);
    const input: RuntimeInput = {
      runtimeTxs: [], entityInputs: [earlier, ...pair, successor, behindSuccessor, unrelated, otherRuntime],
    };
    const mempool: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, input, mempool, 10)).toBe(2);
    expect(input.entityInputs).toEqual([earlier, ...pair, unrelated, otherRuntime]);
    expect(mempool.entityInputs).toEqual([successor, behindSuccessor]);

    // The next pair shares one Account with the answer. It waits whole, and so does the next frame of its other Account.
    const nextPair = [from(other, [stranger], runtimeId, 'second', 'proposal'), from(hub, [user], runtimeId, 'second', 'proposal')];
    const behindFreeLeg = from(other, [stranger]);
    const second: RuntimeInput = { runtimeTxs: [], entityInputs: [...pair, ...nextPair, behindFreeLeg] };
    const waiting: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, second, waiting, 10)).toBe(3);
    expect(second.entityInputs).toEqual(pair);
    expect(waiting.entityInputs).toEqual([...nextPair, behindFreeLeg]);

    // The sender repeats its answer after a restart. The repeated pair is a pair of its own and stays behind the successor.
    const repeated = pair.map(leg => ({ ...leg }));
    const third: RuntimeInput = { runtimeTxs: [], entityInputs: [...pair, successor, ...repeated] };
    const behind: RuntimeInput = { runtimeTxs: [], entityInputs: [] };
    expect(applyEntityHeightDurabilityBarrier(env, third, behind, 10)).toBe(3);
    expect(third.entityInputs).toEqual(pair);
    expect(behind.entityInputs).toEqual([successor, ...repeated]);

    // A stranger names the same pair beside it. That input is its own, so the pair still enters whole.
    const strange = from(hub, [stranger], signer('dd'), 'first');
    const strangeAnswer = from(hub, [stranger], signer('dd'), 'zero');
    const beside: RuntimeInput = { runtimeTxs: [], entityInputs: [strangeAnswer, strange, ...pair] };
    expect(applyEntityHeightDurabilityBarrier(env, beside, { runtimeTxs: [], entityInputs: [] }, 10)).toBe(1);
    expect(beside.entityInputs).toEqual([strangeAnswer, ...pair]);

    // Two answers of one marker on the same Account are no pair: each takes its turn, and none waits for ever.
    const sameAccount = [from(hub, [user], runtimeId, 'third'), from(hub, [user], runtimeId, 'third')];
    const fourth: RuntimeInput = { runtimeTxs: [], entityInputs: [...sameAccount] };
    expect(applyEntityHeightDurabilityBarrier(env, fourth, { runtimeTxs: [], entityInputs: [] }, 10)).toBe(1);
  });
});
