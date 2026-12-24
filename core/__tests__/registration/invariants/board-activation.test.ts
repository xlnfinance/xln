import { afterEach, describe, expect, test } from 'bun:test';
import { AbiCoder, zeroPadValue } from 'ethers';

import { hashSelfContinuationTx } from '../../../entity/auth/authorization';
import { assertSignedEntityCommand, buildSignedEntityCommand } from '../../../entity/command';
import { applyEntityInput } from '../../../entity/consensus';
import {
  getActivatedFrameConfig,
  getNextAuthority,
} from '../../../entity/consensus/authority/board-activation';
import { validateFrameJRange } from '../../../entity/consensus/j-prefix/prefix-round';
import { boardSyncInput } from '../../../runtime/delivery/topology/board-sync';
import type { ApplyEntityInputContext } from '../../../entity/consensus/input/types';
import { prepareEntityInputIngress } from '../../../entity/consensus/input/ingress';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { commitEntityFrameCandidateState, createEntityFrameCandidateState } from '../../../entity/state-clone';
import type { ConsensusConfig, EntityFrame, EntityOutput } from '../../../entity/types';
import { buildRuntimeRecoveryCheckpointSnapshot } from '../../../node/storage/wal/snapshot';
import { FailureDispositionError } from '../../../protocol/errors/failure-taxonomy';
import { closeInfraDb, restoreEnvFromCheckpointSnapshot } from '../../../runtime';
import { getEntityLeaderTimeoutMs } from '../../../entity/consensus/leader';
import { getJEventJurisdictionRef } from '../../../jurisdiction/machine/event-observation';
import { markLocalJAuthorityRuntimeTx } from '../../../jurisdiction/machine/registration-evidence';
import { createRuntimeEntityInputBatchContext, type RuntimeEntityInputApplyOptions } from '../../../runtime/admit/entity-input-contract';
import { drainImmediateCrossJurisdictionOutputs } from '../../../runtime/admit/entity-input-output';
import { createDueScheduledWakeInputs, deleteScheduledWakeIndex } from '../../../runtime/mempool/scheduled-wake';
import { applyRuntimeTx } from '../../../runtime/tx/tx-handlers';
import type { RuntimeReplica } from '../../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { EntityTx } from '../../../types/entity-tx';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import {
  blockHash, boardEvent, closeCompanies, createCompany, jurisdiction, registeredEntityId,
} from '../../helpers/jurisdiction/board-activation';

type Company = ReturnType<typeof createCompany>;

const restoredRuntimes: RuntimeReplica[] = [];
afterEach(async () => {
  for (const env of restoredRuntimes.splice(0)) await closeInfraDb(env);
  await closeCompanies();
});

/** The device stops and starts again from its own snapshot. */
const restart = async (company: Company, label: string): Promise<void> => {
  const { env } = company.nodes.get(company.seat(label))!;
  const snapshot = buildRuntimeRecoveryCheckpointSnapshot(env);
  await closeInfraDb(env);
  const restored = await restoreEnvFromCheckpointSnapshot(snapshot, {
    runtimeSeed: env.runtimeSeed,
    runtimeId: env.runtimeId,
  });
  restoredRuntimes.push(restored);
  restored.state.timestamp = env.state.timestamp;
  restored.scenarioMode = true;
  const replica = restored.state.eReplicas.get(`${registeredEntityId}:${company.seat(label)}`)!;
  company.nodes.set(company.seat(label), { env: restored, replica });
};

/** Runs a frame until the first seat has voted to commit it. Every message still on its way is lost. */
const deliverUntilLocked = async (company: Company, labels: string, outputs: readonly EntityOutput[]): Promise<string> => {
  const locked = () => [...labels].find(label => replicaOf(company, label).lockedQC);
  await company.deliver(outputs, { stopOnOutput: () => locked() !== undefined });
  const label = locked();
  if (!label) throw new Error('TEST_LOCK_REQUIRED');
  return label;
};

const chat = (signerId: string, message: string): EntityTx => ({ type: 'chat', data: { from: signerId, message } });

/** The Runtime of this device hands its seat what an Entity committed for it. Returns what the seat then sends. */
const handOver = async (
  node: ReturnType<Company['open']>, sourceEntityId: string, sourceSignerId: string, tx: EntityTx,
): Promise<EntityOutput[]> => {
  const { env, replica: { signerId } } = node;
  const key = `${registeredEntityId}:${signerId}`;
  env.state.eReplicas.set(key, node.replica);
  const context = createRuntimeEntityInputBatchContext([]);
  context.crossJCommandQueue.push({
    kind: 'entity-txs', sourceEntityId, sourceSignerId, targetEntityId: registeredEntityId, targetSignerId: signerId, entityTxs: [tx],
  });
  await drainImmediateCrossJurisdictionOutputs(env, { isReplay: false } as RuntimeEntityInputApplyOptions, context);
  node.replica = env.state.eReplicas.get(key)!;
  return context.entityOutbox;
};

const observeAll = async (company: Company, labels: string, events: readonly JurisdictionEvent[]): Promise<void> => {
  const outputs: EntityOutput[] = [];
  for (const label of labels) outputs.push(...await company.observe(company.nodes.get(company.seat(label))!, events));
  await company.deliver(outputs);
  await company.askAll();
};

const replicaOf = (company: Company, label: string) => company.nodes.get(company.seat(label))!.replica;

const expectBoard = (company: Company, label: string, height: number, config: ConsensusConfig): void => {
  const { state } = replicaOf(company, label);
  expect(state.height).toBe(height);
  expect(state.config).toEqual(config);
};

/** An activation whose bytes this Entity machine cannot represent; the contract accepts such boards. */
const foreignActivation = (company: Company, previousBoardHash: string, member: string, delay = 0): JurisdictionEvent => {
  const encodedBoard = AbiCoder.defaultAbiCoder().encode(
    ['tuple(uint16,bytes32[],uint16[],uint32,uint32,uint32)'],
    [[1, [member], [1], delay, 0, 0]],
  );
  return boardEvent('BoardActivated', hashBoard(encodedBoard).toLowerCase(), { height: 3, previousBoardHash, encodedBoard });
};

const rejectionOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FailureDispositionError);
    expect((error as FailureDispositionError).disposition).toBe('reject');
    return (error as FailureDispositionError).code;
  }
  throw new Error('TEST_REJECTION_EXPECTED');
};

describe('the board of a company comes from its activation on chain', () => {
  test.each([
    ['one seat to one other seat', 1n, 'A', 1n, 'B', 'AB'],
    ['one seat to two seats that both sign', 1n, 'A', 2n, 'AB', 'AB'],
    ['two of two to two other seats', 2n, 'AB', 2n, 'CD', 'ABCD'],
    ['two of three to a partly new two of three', 2n, 'ABC', 2n, 'ADE', 'ABCDE'],
    ['two of three while one new seat is offline', 2n, 'ABC', 2n, 'CDE', 'ABCD'],
    ['three seats to one of them', 2n, 'ABC', 1n, 'B', 'ABC'],
  ])('%s', async (name, oldThreshold, oldSeats, newThreshold, newSeats, online) => {
    const seats = (labels: string) => Object.fromEntries([...labels].map(label => [label, 1n]));
    const company = createCompany(`activation:${name}`, oldThreshold, seats(oldSeats));
    const next = company.board(newThreshold, seats(newSeats));
    for (const label of online) company.open(label);

    await observeAll(company, online, [company.activate(company.firstBoard, next)]);

    for (const label of [...newSeats].filter(seat => online.includes(seat))) {
      expectBoard(company, label, 1, next);
      const { certifiedFrameHead, mempool, state } = replicaOf(company, label);
      expect(state.leaderState).toEqual({ activeValidatorId: next.validators[0]!, view: 0, changedAtHeight: 1 });
      expect(state.lastFinalizedJHeight).toBe(3);
      expect(mempool).toEqual([]);
      expect(certifiedFrameHead?.frame.txs.map(tx => tx.type)).toEqual(['j_event']);
      const signers = [...certifiedFrameHead?.frame.jPrefixCertificate?.attestations.keys() ?? []];
      expect(signers.length).toBeGreaterThan(0);
      expect(signers.every(signer => next.validators.includes(signer))).toBe(true);
    }

    // Only the new board certifies what follows.
    const leader = newSeats[0]!;
    if (online.includes(leader)) {
      await company.say(leader, 'the new board is in charge');
      for (const label of [...newSeats].filter(seat => online.includes(seat))) expectBoard(company, label, 2, next);
    }
    for (const label of [...oldSeats].filter(seat => !newSeats.includes(seat))) {
      const before = replicaOf(company, label).state.height;
      try {
        await company.say(label, 'the replaced board is not');
      } catch (error) {
        // A replaced seat that already holds the new board's frame is told so at once.
        expect(error).toMatchObject({ disposition: 'reject', rejection: expect.stringMatching(/^ENTITY_COMMAND_AUTHOR_NOT_ON_BOARD:/) });
      }
      expect(replicaOf(company, label).state.height).toBe(before);
    }
  });

  test.each([['one block', 3], ['two blocks', 5], ['two distant blocks', 1_205]])(
    'two activations in %s are one frame of the last board, wherever each watcher stopped',
    async (name, secondHeight) => {
      const company = createCompany(`activation-chain:${name}`, 1n, { A: 1n });
      const middle = company.board(1n, { B: 1n });
      const last = company.board(2n, { C: 1n, D: 1n });
      const events = [
        company.activate(company.firstBoard, middle),
        company.activate(middle, last, { height: secondHeight, logIndex: 1, boardEpoch: 2 }),
      ];
      const outputs = [];
      for (const label of 'ABCD') {
        outputs.push(...await company.observe(company.open(label), events, label === 'D' ? secondHeight + 7 : undefined));
      }
      expect(outputs.some(output => output.signerId === company.seat('B'))).toBe(false);
      await company.deliver(outputs);
      await company.askAll();
      expectBoard(company, 'C', 1, last);
      expectBoard(company, 'D', 1, last);
      expect(replicaOf(company, 'C').state.lastFinalizedJHeight).toBe(secondHeight);
      expect(replicaOf(company, 'B').state.config).not.toEqual(middle);
    },
  );

  test('a device that restarts between the proposal and the activation, and again before the frame, takes its seat', async () => {
    const company = createCompany('activation-restart', 1n, { A: 1n });
    const next = company.board(2n, { B: 1n, C: 1n });
    const a = company.open('A');
    const b = company.open('B');
    company.open('C');
    b.env.state.eReplicas.set(`${registeredEntityId}:${company.seat('B')}`, b.replica);
    await restart(company, 'B');

    const activation = company.activate(company.firstBoard, next);
    await company.observe(a, [activation]);
    const fromB = await company.observe(company.nodes.get(company.seat('B'))!, [activation]);
    await restart(company, 'B');
    expect(getNextAuthority(company.nodes.get(company.seat('B'))!.env, replicaOf(company, 'B')).activationHeight).toBe(3);
    const fromC = await company.observe(company.nodes.get(company.seat('C'))!, [activation]);
    await company.deliver([...fromB, ...fromC]);
    await company.askAll();
    expectBoard(company, 'B', 1, next);
    expectBoard(company, 'C', 1, next);
  });

  test.each([
    ['a member that is itself a company', `0x${'00'.repeat(31)}05`, 0],
    ['a member id that is not an address', `0x${'c3'.repeat(32)}`, 0],
    ['a delay on the board', undefined, 60],
  ])('%s stops this company and never its Runtime; the next readable board starts it again', async (name, member, delay) => {
    const company = createCompany(`activation-foreign:${name}`, 1n, { A: 1n });
    const a = company.open('A');
    const b = company.open('B');
    const foreign = foreignActivation(
      company, company.boardHash(company.firstBoard), member ?? zeroPadValue(company.seat('B'), 32), delay,
    );
    expect(await company.observe(a, [foreign])).toEqual([]);
    expect(getNextAuthority(a.env, a.replica).stalled).toBe(true);
    await company.say('A', 'nobody can certify this');
    expect(a.replica.state.height).toBe(0);
    expect(a.env.infrastructure?.halted ?? false).toBe(false);
    if (foreign.type !== 'BoardActivated') throw new Error('TEST_ACTIVATION_REQUIRED');

    const next = company.board(1n, { B: 1n });
    const readable = boardEvent('BoardActivated', company.boardHash(next), {
      height: 5, previousBoardHash: foreign.data.newBoardHash, boardEpoch: 2, encodedBoard: encodeBoard(next),
    });
    await company.observe(a, [readable]);
    await company.deliver(await company.observe(b, [foreign, readable]));
    await company.askAll();
    expectBoard(company, 'B', 1, next);
  });

  test('a frame may carry only the exact activation of the current board', () => {
    const company = createCompany('activation-frame', 1n, { A: 1n });
    const { env, replica } = company.open('A');
    const next = company.board(1n, { B: 1n });
    const range = (event: JurisdictionEvent): EntityTx => ({
      type: 'j_event', data: { blocks: [{ blockNumber: 3, blockHash: event.blockHash, eventsHash: '', events: [event] }] },
    } as unknown as EntityTx);
    const activation = company.activate(company.firstBoard, next);
    if (activation.type !== 'BoardActivated') throw new Error('TEST_ACTIVATION_REQUIRED');
    const otherBytes = encodeBoard(company.board(1n, { C: 1n }));

    expect(getActivatedFrameConfig(env, replica.state, [range(activation)])).toEqual(next);
    expect(getActivatedFrameConfig(env, replica.state, [chat(company.seat('A'), 'no activation')])).toBeNull();
    expect(rejectionOf(() => getActivatedFrameConfig(env, replica.state, [
      range(activation), chat(company.seat('B'), 'smuggled'),
    ]))).toBe('BOARD_ACTIVATION_FRAME_SHAPE_INVALID');
    expect(rejectionOf(() => getActivatedFrameConfig(env, replica.state, [
      range({ ...activation, data: { ...activation.data, previousBoardHash: blockHash('99') } }),
    ]))).toBe('BOARD_ACTIVATION_CHAIN_INVALID');
    expect(rejectionOf(() => getActivatedFrameConfig(env, replica.state, [
      range({ ...activation, data: { ...activation.data, encodedBoard: otherBytes } }),
    ]))).toBe('BOARD_ACTIVATION_HASH_MISMATCH');
    expect(rejectionOf(() => getActivatedFrameConfig(env, replica.state, [
      range(foreignActivation(company, company.boardHash(company.firstBoard), `0x${'00'.repeat(31)}05`)),
    ]))).toBe('BOARD_ACTIVATION_UNREPRESENTABLE');
  });

  test('an open proposal of the replaced board ends and the command it carried is refused', async () => {
    const company = createCompany('activation-open-round', 2n, { A: 1n, B: 1n, C: 1n });
    const next = company.board(2n, { A: 1n, D: 1n });
    const a = company.open('A');
    const b = company.open('B');
    company.open('D');
    await company.observe(a, [], 4);
    const fromB = await company.observe(b, [], 4);
    const command = await applyEntityInput(a.env, a.replica, {
      entityId: registeredEntityId,
      signerId: company.seat('A'),
      entityTxs: [chat(company.seat('A'), 'signed for the old board')],
    });
    a.replica = command.workingReplica;
    // B goes silent before it votes, so this proposal of the old board never commits.
    await company.deliver([...fromB, ...command.outputs], { stopOnOutput: output => Boolean(output.proposedFrame) });
    expect(a.replica.proposal?.txs.length).toBeGreaterThan(0);

    const activation = company.activate(company.firstBoard, next, { height: 5 });
    const fromA = await company.observe(a, [activation]);
    expect(a.replica.proposal).toBeUndefined();
    expect(a.replica.bftRound).toBeUndefined();
    await company.observe(b, [activation]);
    await company.deliver([...fromA, ...await company.observe(company.nodes.get(company.seat('D'))!, [activation])]);
    await company.askAll();
    expectBoard(company, 'A', 1, next);
    // A signed command names its board, so the next frame drops this one and takes the fresh one.
    expect(a.replica.mempool).toHaveLength(1);
    await company.say('A', 'signed for the new board');
    expect(a.replica.mempool).toEqual([]);
    expect(a.replica.certifiedFrameHead?.frame.txs.filter(tx => tx.type === 'entityCommand')).toHaveLength(1);
    expectBoard(company, 'A', 2, next);
    expectBoard(company, 'D', 2, next);
  });

  test('a seat of the new board keeps its vote to commit through a conflict of its watcher and a restart', async () => {
    const company = createCompany('activation-lock-rewind', 1n, { A: 1n });
    const next = company.board(2n, { B: 1n, C: 1n, D: 1n });
    const activation = company.activate(company.firstBoard, next);
    await company.observe(company.open('A'), [activation], 4);
    const asks = [];
    for (const label of 'BCD') {
      const node = company.open(label);
      await company.observe(node, [activation], 4);
      asks.push(company.askOrder(node));
    }
    const label = await deliverUntilLocked(company, 'BCD', asks);
    const held = replicaOf(company, label).lockedQC;
    expect(held?.height).toBe(1);

    const { env } = company.nodes.get(company.seat(label))!;
    env.state.eReplicas.set(`${registeredEntityId}:${company.seat(label)}`, replicaOf(company, label));
    await applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId: registeredEntityId,
        signerId: company.seat(label),
        jurisdictionRef: getJEventJurisdictionRef(jurisdiction),
        conflictingHeight: 4,
        conflictingBlockHash: blockHash('99'),
      },
    }));
    expect(replicaOf(company, label).lockedQC).toEqual(held!);
    // The replaced board gets nothing from this seat while the watcher reads the activation again.
    expect(getNextAuthority(env, replicaOf(company, label))).toMatchObject({ activationHeight: null, stalled: true });
    await restart(company, label);
    expect(replicaOf(company, label).lockedQC).toEqual(held!);

    const node = company.nodes.get(company.seat(label))!;
    await company.observe(node, [activation], 5);
    // It asks the others again, with the vote in hand.
    expect(node.replica.memberSync).toBeDefined();
    delete node.replica.memberSync;
    expect(getNextAuthority(node.env, node.replica)).toMatchObject({ activationHeight: 3, stalled: false });
    expect(node.replica.lockedQC).toEqual(held!);
  });

  test('a seat that voted to commit a frame of the old board waits one day for it, then serves the new board', async () => {
    const DAY = 24 * 60 * 60 * 1_000;
    const activatedAt = 1_700_000_000_000;
    const company = createCompany('activation-lock-release', 2n, { A: 1n, B: 1n, C: 1n });
    const next = company.board(3n, { A: 1n, B: 1n, C: 1n });
    const setTime = (timestamp: number): void => {
      for (const { env } of company.nodes.values()) env.state.timestamp = timestamp;
    };
    const opening = [];
    for (const label of 'ABC') opening.push(...await company.observe(company.open(label), [], 4));
    setTime(activatedAt);
    await company.deliver(opening);
    const a = company.nodes.get(company.seat('A'))!;
    const command = await applyEntityInput(a.env, a.replica, {
      entityId: registeredEntityId,
      signerId: company.seat('A'),
      entityTxs: [chat(company.seat('A'), 'signed for the old board')],
    });
    a.replica = command.workingReplica;
    const label = await deliverUntilLocked(company, 'ABC', command.outputs);
    const held = company.nodes.get(company.seat(label))!;

    const activation = company.activate(company.firstBoard, next, { height: 5 });
    const early = [];
    for (const label of 'ABC') early.push(...await company.observe(company.nodes.get(company.seat(label))!, [activation]));
    await company.deliver(early);
    expect(getNextAuthority(held.env, held.replica).activationHeight).toBeNull();
    for (const seat of 'ABC') expectBoard(company, seat, 0, company.firstBoard);

    // A second replacement does not start the day again.
    const last = company.board(3n, { A: 2n, B: 1n, C: 1n });
    const second = company.activate(next, last, {
      height: 6, boardEpoch: 2, previousBoardValidUntil: (activatedAt + 8 * DAY) / 1_000,
    });
    setTime(activatedAt + DAY - 1);
    for (const seat of 'ABC') await company.observe(company.nodes.get(company.seat(seat))!, [activation, second]);
    expect(held.replica.lockedQC?.height).toBe(1);

    setTime(activatedAt + DAY);
    const late = await company.observe(held, [], 7);
    expect(held.replica.lockedQC).toBeUndefined();
    expect(held.replica.memberSync).toBeDefined();
    await company.deliver(late);
    // Nobody has the frame that it waited for, and every other seat says so.
    await company.ask(held);
    expect(held.replica.memberSync).toBeUndefined();
    await company.askAll();
    for (const seat of 'ABC') expectBoard(company, seat, 1, last);
  });

  /** What the seat answers to this frame before it looks at the votes in it. */
  const judge = (company: Company, label: string, frame: EntityFrame) => {
    const { env, replica } = company.nodes.get(company.seat(label))!;
    const context = { env, workingReplica: replica } as ApplyEntityInputContext;
    return validateFrameJRange(context, frame, frame.leader.proposerSignerId, 'PROPOSAL')?.outcome;
  };

  test('a seat that voted to commit a frame of the old board accepts no frame of the new one', async () => {
    const company = createCompany('activation-lock-other-board', 2n, { A: 1n, B: 1n, C: 1n });
    const next = company.board(2n, { D: 1n, E: 1n, A: 1n, B: 1n, C: 1n });
    const opening = [];
    for (const label of 'ABC') opening.push(...await company.observe(company.open(label), [], 4));
    await company.deliver(opening);
    const a = company.nodes.get(company.seat('A'))!;
    const command = await applyEntityInput(a.env, a.replica, {
      entityId: registeredEntityId,
      signerId: company.seat('A'),
      entityTxs: [chat(company.seat('A'), 'signed for the old board')],
    });
    a.replica = command.workingReplica;
    const label = await deliverUntilLocked(company, 'ABC', command.outputs);

    const activation = company.activate(company.firstBoard, next, { height: 5 });
    const held = company.nodes.get(company.seat(label))!;
    await company.observe(held, [activation]);
    const locked = held.replica;
    // Without this seat no two of the old board can finish that frame. So the new one starts when both others say so.
    for (const seat of [...'ABC'].filter(seat => seat !== label)) {
      await company.observe(company.nodes.get(company.seat(seat))!, [activation]);
    }
    for (const seat of 'DE') await company.observe(company.open(seat), [activation]);
    await company.askAll();
    const frame = replicaOf(company, 'D').certifiedFrameHead!.frame;
    expect(replicaOf(company, 'D').state.config).toEqual(next);
    // Until the new board has committed its frame, this seat holds to its vote.
    held.replica = locked;
    expect(judge(company, label, frame)).toEqual({ kind: 'rejected', code: 'PROPOSAL_OTHER_BOARD' });
  });

  test('a seat that leads again leaves out the chain range that another leader finalized', async () => {
    const company = createCompany('range-of-former-leader', 2n, { A: 1n, B: 1n, C: 1n });
    const observe = async (height: number): Promise<void> => {
      const outputs = [];
      for (const label of 'ABC') outputs.push(...await company.observe(company.nodeOf(label), [], height));
      await company.deliver(outputs);
    };
    /** Two seats give up on the third one, which leads, and go on under the next leader. Then the third one is back. */
    const goOnWithout = async (absent: string, leader: string): Promise<void> => {
      const away = company.goOffline(absent);
      const { height } = away.replica.state;
      const present = [...'ABC'].filter(label => label !== absent);
      for (const label of present) await company.say(label, `without ${absent}`);
      for (const label of present) {
        const node = company.nodeOf(label);
        const { env } = node;
        env.state.timestamp += getEntityLeaderTimeoutMs(Number.MAX_SAFE_INTEGER);
        env.state.eReplicas.set(`${registeredEntityId}:${company.seat(label)}`, node.replica);
        deleteScheduledWakeIndex(env);
        for (const input of createDueScheduledWakeInputs(env, env.state.timestamp)) {
          const result = await applyEntityInput(env, node.replica, input);
          node.replica = result.workingReplica;
          await company.deliver(result.outputs);
        }
      }
      const { certifiedFrameHead, state } = replicaOf(company, leader);
      expect(certifiedFrameHead?.frame.leader.proposerSignerId).toBe(company.seat(leader));
      expect(state.height).toBeGreaterThan(height);
      company.goOnline(away);
      await company.deliver([boardSyncInput(registeredEntityId, company.seat(absent), company.seat(leader)) as EntityOutput]);
      expect(replicaOf(company, absent).state.height).toBe(state.height);
    };
    for (const label of 'ABC') company.open(label);
    await observe(4);
    await goOnWithout('A', 'B');
    await observe(6);
    // The frame of B with the next range reaches nobody.
    await company.deliver(
      await company.command('B', company.chat('B', 'frame that is lost')),
      { lost: ({ proposedFrame }) => proposedFrame !== undefined },
    );
    await goOnWithout('B', 'C');
    const { mempool, state } = replicaOf(company, 'B');
    expect(state.lastFinalizedJHeight).toBe(6);
    expect(mempool.map(({ type }) => type)).toContain('j_event');
    await goOnWithout('C', 'B');
    expect(replicaOf(company, 'B').mempool).toEqual([]);
  });

  test('a seat waits for a later board and refuses an earlier one, also when the first board came back', async () => {
    const company = createCompany('activation-order', 2n, { A: 1n, B: 1n });
    const middle = company.board(1n, { C: 1n, B: 1n });
    const last = company.board(1n, { D: 1n });
    const first = company.activate(company.firstBoard, middle);
    // The same company on devices whose watchers show both changes at once: the last board signs the first frame.
    const ahead = createCompany('activation-order', 2n, { A: 1n, B: 1n });
    for (const label of 'BCD') {
      await ahead.observe(ahead.open(label), [first, ahead.activate(middle, last, { height: 5, boardEpoch: 2 })]);
    }
    await ahead.askAll();
    expectBoard(ahead, 'D', 1, last);

    const a = company.open('A');
    const b = company.open('B');
    const c = company.open('C');
    for (const node of [b, c]) await company.observe(node, [first]);
    // B hears nothing of the frame of the middle board, and nobody hears that B is free to sign for it.
    await company.ask(c, { lost: ({ signerId, proposedFrame }) => signerId === company.seat('B') && proposedFrame !== undefined });
    await company.ask(b, { lost: ({ signerId }) => signerId !== company.seat('B') });
    expectBoard(company, 'C', 1, middle);
    expectBoard(company, 'B', 0, company.firstBoard);
    expect(judge(company, 'B', replicaOf(ahead, 'D').certifiedFrameHead!.frame)?.kind).toBe('deferred');
    const events = [first, company.activate(middle, company.firstBoard, { height: 5, boardEpoch: 2 })];
    expect(await company.observe(a, events)).toEqual([]);
    // A has asked too, and nobody told it about the frame of the middle board.
    delete a.replica.memberSync;
    const votes = await company.observe(a, events, 6);
    expect(judge(company, 'A', c.replica.certifiedFrameHead!.frame)).toEqual({ kind: 'rejected', code: 'PROPOSAL_OTHER_BOARD' });
    const vote = votes.find(output => output.signerId === company.seat('B') && output.jPrefixAttestations)!;
    const answer = await applyEntityInput(b.env, b.replica, vote);
    expect(answer.outcome).toEqual({ kind: 'deferred', reason: 'J_PREFIX_ACTIVATION_WAIT' });
  });

  /** C has voted to commit frame 1 of the old board and was off for a day. A and B have that frame. */
  const missCommittedFrame = async (seed: string) => {
    const DAY = 24 * 60 * 60 * 1_000;
    const activatedAt = 1_700_000_000_000;
    const company = createCompany(seed, 2n, { A: 1n, B: 1n, C: 1n });
    const next = company.board(1n, { C: 1n });
    const nodeC = () => company.nodes.get(company.seat('C'))!;
    const opening = [];
    for (const label of 'ABC') opening.push(...await company.observe(company.open(label), [], 4));
    for (const { env } of company.nodes.values()) env.state.timestamp = activatedAt;
    await company.deliver(opening);
    const a = company.nodes.get(company.seat('A'))!;
    const command = await applyEntityInput(a.env, a.replica, {
      entityId: registeredEntityId,
      signerId: company.seat('A'),
      entityTxs: [chat(company.seat('A'), 'signed for the old board')],
    });
    a.replica = command.workingReplica;
    await company.deliver(command.outputs, {
      lost: ({ signerId }) => signerId === company.seat('C') && replicaOf(company, 'C').lockedQC !== undefined,
    });
    expect(replicaOf(company, 'C').lockedQC?.height).toBe(1);
    for (const label of 'AB') expectBoard(company, label, 1, company.firstBoard);
    expectBoard(company, 'C', 0, company.firstBoard);

    nodeC().env.state.eReplicas.set(`${registeredEntityId}:${company.seat('C')}`, replicaOf(company, 'C'));
    await restart(company, 'C');
    expect(replicaOf(company, 'C').lockedQC?.height).toBe(1);
    const c = nodeC();
    for (const { env } of company.nodes.values()) env.state.timestamp = activatedAt + DAY;
    const activation = company.activate(company.firstBoard, next, { height: 5 });
    const outputs = await company.observe(c, [activation], 7);
    expect(c.replica.lockedQC).toBeUndefined();
    // The first page of its watcher ends the vote. The new board of this seat alone could sign at once.
    expect(outputs).toEqual([]);
    expectBoard(company, 'C', 0, company.firstBoard);
    return { activatedAt, activation, c, company, next, now: activatedAt + DAY };
  };

  test('a seat whose vote ended while it was off takes the frame it voted for before it signs for the new board', async () => {
    const { activation, c, company, next } = await missCommittedFrame('activation-lock-away');
    for (const label of 'AB') await company.observe(company.nodes.get(company.seat(label))!, [activation], 7);
    const committed = replicaOf(company, 'A').certifiedFrameHead!.frame.hash;
    await company.ask(c);
    expect(c.replica.memberSync).toBeUndefined();
    expectBoard(company, 'C', 2, next);
    expect(c.replica.certifiedFrameHead?.frame.parentFrameHash).toBe(committed);
  });

  test('a seat that takes the frame it voted for asks for later ones before it signs for the new board', async () => {
    const company = createCompany('activation-lock-next-frame', 2n, { A: 1n, B: 1n, C: 1n });
    const next = company.board(1n, { C: 1n });
    const opening = [];
    for (const label of 'ABC') opening.push(...await company.observe(company.open(label), [], 4));
    await company.deliver(opening);
    const lost = ({ signerId }: EntityOutput) =>
      signerId === company.seat('C') && replicaOf(company, 'C').lockedQC !== undefined;
    let firstFrame: EntityFrame | undefined;
    for (const message of ['first', 'second']) {
      const a = company.nodes.get(company.seat('A'))!;
      const { outputs, workingReplica } = await applyEntityInput(a.env, a.replica, {
        entityId: registeredEntityId, signerId: company.seat('A'), entityTxs: [chat(company.seat('A'), message)],
      });
      a.replica = workingReplica;
      await company.deliver(outputs, { lost });
      firstFrame ??= replicaOf(company, 'A').certifiedFrameHead!.frame;
    }
    expectBoard(company, 'A', 2, company.firstBoard);
    expect(firstFrame?.height).toBe(1);
    const c = company.nodes.get(company.seat('C'))!;
    expect(c.replica.lockedQC?.height).toBe(1);
    const activation = company.activate(company.firstBoard, next, { height: 5 });
    await company.observe(c, [activation]);
    expect(c.replica.lockedQC?.height).toBe(1);

    // Its watcher is ahead of the others, and only the first of their two frames arrives.
    await company.deliver([{ entityId: registeredEntityId, signerId: company.seat('C'), proposedFrame: firstFrame! }]);
    expect(c.replica.state.height).toBe(1);
    expect(c.replica.memberSync).toBeDefined();
    const secondFrame = replicaOf(company, 'A').certifiedFrameHead!.frame.hash;
    for (const label of 'AB') await company.observe(company.nodes.get(company.seat(label))!, [activation]);
    await company.askAll();
    expectBoard(company, 'C', 3, next);
    expect(c.replica.certifiedFrameHead?.frame.parentFrameHash).toBe(secondFrame);
  });

  // A restored device has the vote but not the executed frame, so it must judge the frame again.
  test.each(['', 'A', 'B'])('a seat that leaves the board after its vote to commit still finishes that frame (restored: %p)', async restored => {
    const company = createCompany(`activation-lock-leaves-${restored}`, 2n, { A: 1n, B: 1n });
    const next = company.board(2n, { B: 1n, C: 1n });
    const opening = [];
    for (const label of 'AB') opening.push(...await company.observe(company.open(label), [], 4));
    await company.deliver(opening);
    const a = company.nodes.get(company.seat('A'))!;
    const b = company.nodes.get(company.seat('B'))!;
    const { outputs, workingReplica } = await applyEntityInput(a.env, a.replica, {
      entityId: registeredEntityId, signerId: company.seat('A'), entityTxs: [chat(company.seat('A'), 'signed for the old board')],
    });
    a.replica = workingReplica;
    // Both seats hold the prepare certificate, and their votes to commit are lost.
    await company.deliver(outputs, { lost: ({ bftMessage }) => bftMessage?.kind === 'vote' && bftMessage.vote.phase === 'commit' });
    expect([a, b].map(({ replica }) => [replica.state.height, replica.lockedQC?.height])).toEqual([[0, 1], [0, 1]]);

    const activation = company.activate(company.firstBoard, next, { height: 5 });
    for (const node of [a, b]) await company.observe(node, [activation]);
    // B is on the new board, so it asks A.
    expect(b.replica.memberSync).toBeDefined();
    for (const label of restored) await restart(company, label);
    // The two devices connect again: each asks the other one.
    await company.deliver([['A', 'B'], ['B', 'A']].map(([from, to]) =>
      boardSyncInput(registeredEntityId, company.seat(from!), company.seat(to!)) as EntityOutput));
    await company.join('C', 1, [activation]);
    await company.askAll();
    expectBoard(company, 'A', 1, company.firstBoard);
    expectBoard(company, 'B', 2, next);
    expectBoard(company, 'C', 2, next);
  });

  test('members that stay silent cannot hold that seat for longer than one more minute', async () => {
    const { c, company, next, now } = await missCommittedFrame('activation-lock-silent');
    await company.ask(c, { lost: ({ signerId }) => signerId !== company.seat('C') });
    expectBoard(company, 'C', 0, company.firstBoard);
    expect(c.replica.memberSync?.asked?.since).toBe(now);
    await company.askForMinute(c, { lost: ({ signerId }) => signerId !== company.seat('C') });
    expect(c.replica.memberSync).toBeUndefined();
    expect(c.env.state.timestamp).toBe(now + 60_000);
    expectBoard(company, 'C', 1, next);
  });

  test('after the board grew, the wallet beside the first director still starts the dispute of the other half', async () => {
    const company = createCompany('activation-sibling-dispute', 1n, { A: 1n });
    // B leads the new board, so A has to hand the request on.
    const next = company.board(2n, { B: 1n, A: 1n });
    const [wallet, sourceHub, targetHub] = [blockHash('41'), blockHash('42'), blockHash('43')];
    const half = { tokenId: 1, amount: 10n };
    const pull = { ...half, signedAmount: 10n, fullHash: blockHash('11'), partialRoot: blockHash('22') };
    const order: CrossJurisdictionSwapRoute = {
      orderId: 'opened-by-one-director',
      source: { ...half, jurisdiction: 'source', entityId: wallet, counterpartyEntityId: sourceHub },
      target: { ...half, jurisdiction: 'target', entityId: targetHub, counterpartyEntityId: registeredEntityId },
      sourcePull: { ...pull, pullId: 'source' },
      targetPull: { ...pull, pullId: 'target' },
      sourceSignerId: company.seat('A'), targetSignerId: company.seat('A'),
      sourceHubSignerId: company.seat('C'), targetHubSignerId: company.seat('D'),
      status: 'resting', createdAt: 1, updatedAt: 1,
    };
    const [a, b] = (['A', 'B'] as const).map(label => {
      const node = company.open(label);
      const state = createEntityFrameCandidateState(node.replica.state);
      state.crossJurisdictionSwaps!.set(order.orderId, structuredClone(order));
      node.replica.state = commitEntityFrameCandidateState(state);
      return node;
    }) as [ReturnType<Company['open']>, ReturnType<Company['open']>];
    const request: EntityTx = {
      type: 'crossJurisdictionForceSiblingDispute', data: { routeId: order.orderId, observedCounterpartyEntityId: sourceHub },
    };

    const activation = company.activate(company.firstBoard, next);
    const fromA = await company.observe(a, [activation]);
    fromA.push(...await handOver(a, wallet, company.seat('A'), request));
    expect(a.replica.mempool.map(tx => tx.type)).toEqual(['runtimeOutput']);
    await company.deliver([...fromA, ...await company.observe(b, [activation])]);
    await company.askAll();
    await company.say('A', 'the new board is complete');

    for (const { replica: { mempool, state } } of [a, b]) {
      expect(state.config).toEqual(next);
      expect(mempool).toEqual([]);
      // The request and the message: two commands under the signature of A, and none of them was refused.
      expect(state.entityCommandNonces?.bySigner.get(company.seat('A'))?.nonce).toBe(2n);
    }
    // Only the director whom the order names answers for it alone.
    const byOther = buildSignedEntityCommand(b.env, b.replica.state, company.seat('B'), [request]);
    expect(() => assertSignedEntityCommand(b.env, b.replica.state, byOther)).toThrow('ENTITY_COMMAND_SIBLING_DISPUTE_AUTHOR_INVALID');
  });

  test('both seats hold the next work of the company until one frame has done it', async () => {
    const company = createCompany('activation-next-work', 2n, { A: 1n, B: 1n });
    const work: EntityTx = { type: 'processHtlcTimeouts', data: {} };
    const nodes = [company.open('A'), company.open('B')];
    const outputs: EntityOutput[] = [];
    for (const node of nodes) {
      node.replica.state.pendingSelfContinuations = new Map([[hashSelfContinuationTx(work), 1]]);
      outputs.push(...await company.observe(node, [], 4));
      outputs.push(...await handOver(node, registeredEntityId, company.seat('A'), work));
      expect(node.replica.mempool.map(tx => tx.type)).toEqual(['runtimeOutput']);
    }
    await company.deliver(outputs);
    await company.say('B', 'work is done');
    for (const node of nodes) {
      // A copy that comes too late is dropped, because the state no longer counts the work.
      await handOver(node, registeredEntityId, company.seat('A'), work);
      expect(node.replica.state.pendingSelfContinuations).toBeUndefined();
      expect(node.replica.mempool).toEqual([]);
    }
  });

  test('a replaced seat refuses a local Cross-swap command instead of stopping its Runtime', async () => {
    const company = createCompany('activation-cross-j', 1n, { A: 1n });
    const a = company.open('A');
    await company.observe(a, [company.activate(company.firstBoard, company.board(1n, { B: 1n }))]);
    const ingress = prepareEntityInputIngress(a.env, a.replica, {
      entityId: registeredEntityId,
      signerId: company.seat('A'),
      entityTxs: [],
    }, 'cross-j', false, false);
    expect(ingress).toMatchObject({
      accepted: false,
      result: { outcome: { kind: 'rejected', code: 'ENTITY_BOARD_REPLACED' } },
    });
  });
});
