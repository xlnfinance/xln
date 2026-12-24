import { afterEach, expect, test } from 'bun:test';

import { applyEntityInput } from '../../entity/consensus';
import { getMemberSyncDueAt, holdRestoredSeats } from '../../entity/consensus/authority/member-sync';
import { getPrevFrameHash } from '../../entity/consensus/frame/lineage';
import { computeCanonicalEntityConsensusStateHash } from '../../entity/consensus/state-root';
import type { EntityBftMessage, EntityFrame, EntityOutput } from '../../entity/types';
import { fullStateCodec } from '../../node/storage/recovery/checkpoint';
import { decodeBinaryPayload, encodeBinaryPayload } from '../../protocol/serialization/binary-codec';
import { closeInfraDb } from '../../runtime';
import { boardSyncInput, enqueueRestoredBoardSync } from '../../runtime/delivery/topology/board-sync';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../runtime/mempool/scheduled-wake';
import { collectReplicaMempoolWakeInputs } from '../../runtime/mempool/work';
import type { EntityTx } from '../../types/entity-tx';
import { closeCompanies, createCompany, registeredEntityId as entityId } from '../helpers/jurisdiction/board-activation';

type Company = ReturnType<typeof createCompany>;
type Synced = Extract<EntityBftMessage, { kind: 'synced' }>;

afterEach(closeCompanies);

const nodeOf = (company: Company, label: string) => company.nodeOf(label);
const replicaOf = (company: Company, label: string) => company.nodeOf(label).replica;

/** A 2-of-3 company whose seats have all read the network up to block 4 and signed nothing yet. */
const openCompany = async (seed: string, labels = 'ABC'): Promise<Company> => {
  const company = createCompany(`full-state:${seed}`, 2n, { A: 1n, B: 1n, C: 1n });
  const opening = [];
  for (const label of labels) opening.push(...await company.observe(company.open(label), [], 4));
  await company.deliver(opening);
  return company;
};

const signFrames = async (company: Company, count: number): Promise<void> => {
  for (let index = 1; index <= count; index++) await company.say('A', `frame ${index}`);
};

const expectSame = (company: Company, labels: string, height: number): void => {
  const replicas = [...labels].map(label => replicaOf(company, label));
  expect(replicas.map(({ state }) => state.height)).toEqual(replicas.map(() => height));
  expect(new Set(replicas.map(({ state }) => computeCanonicalEntityConsensusStateHash(state))).size).toBe(1);
  expect(new Set(replicas.map(({ certifiedFrameHead }) => certifiedFrameHead?.frame.hash)).size).toBe(1);
  expect(replicas.map(({ memberSync }) => memberSync)).toEqual(replicas.map(() => undefined));
};

/** What `from` answers to seat `to`, which says that its last frame is at `height`. */
const answerOf = async (company: Company, from: string, to: string, height: number, askedAt = 1): Promise<Synced> => {
  const node = nodeOf(company, from);
  // The hash matters only at equal heights, where an answer confirms the same frame.
  const frameHash = getPrevFrameHash(node.replica.state);
  const { outputs } = await applyEntityInput(node.env, node.replica, {
    entityId, signerId: company.seat(from), bftMessage: { kind: 'sync', signerId: company.seat(to), height, frameHash, askedAt },
  }, { fullStateCodec });
  const message = outputs.find(({ bftMessage }) => bftMessage?.kind === 'synced')?.bftMessage;
  if (message?.kind !== 'synced') throw new Error('TEST_ANSWER_REQUIRED');
  return message;
};

const receive = async (company: Company, label: string, bftMessage: EntityBftMessage) => {
  const node = nodeOf(company, label);
  const result = await applyEntityInput(node.env, node.replica, structuredClone({
    entityId, signerId: company.seat(label), bftMessage,
  }), { fullStateCodec });
  node.replica = result.workingReplica;
  return result;
};

const votesOf = (company: Company, label: string, outputs: readonly EntityOutput[]) => outputs.flatMap(({ bftMessage }) =>
  bftMessage?.kind === 'vote' && bftMessage.vote.voterId.toLowerCase() === company.seat(label) ? [bftMessage.vote] : []);

test('a seat that missed three frames gets the full state and signs the next frame', async () => {
  const company = await openCompany('behind');
  const away = company.goOffline('C');
  await signFrames(company, 3);
  expect(away.replica.state.height).toBe(0);
  company.goOnline(away);
  // It is only behind, not held: it asks when a member connects.
  await company.deliver([boardSyncInput(entityId, company.seat('C'), company.seat('A')) as EntityOutput]);
  expectSame(company, 'ABC', 3);
  // B is gone now, so the company goes on only if C signs.
  company.goOffline('B');
  await company.say('A', 'signed by A and C');
  expectSame(company, 'AC', 4);
});

test('a finished frame with a gap before it makes the seat ask for the full state', async () => {
  const company = await openCompany('gap');
  const away = company.goOffline('C');
  await signFrames(company, 2);
  company.goOnline(away);
  await company.deliver([{ entityId, signerId: company.seat('C'), proposedFrame: replicaOf(company, 'A').certifiedFrameHead!.frame }]);
  expect(away.replica.memberSync).toMatchObject({ signsFrom: 2 });
  await company.ask(away);
  expectSame(company, 'ABC', 2);
});

test('a seat that lost its device signs again only with the full state, and the company needs its signature', async () => {
  const company = await openCompany('lost', 'AC');
  await signFrames(company, 3);
  expectSame(company, 'AC', 3);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 3, [], 4);
  await company.ask(c);
  // B never answers. The seat has the full state, but it still waits one minute for B.
  expect(c.replica.state.height).toBe(3);
  expect(c.replica.memberSync).toBeDefined();
  await company.askForMinute(c);
  expectSame(company, 'AC', 3);
  await company.say('A', 'both seats sign');
  expectSame(company, 'AC', 4);
});

test('a completely new board takes over with the full state from two members of the old one', async () => {
  const company = await openCompany('new-board');
  await signFrames(company, 3);
  const next = company.board(2n, { D: 1n, E: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  for (const label of 'ABC') await company.observe(nodeOf(company, label), [activation]);
  // No two of the old board can sign without one of these two.
  company.goOffline('C');
  const seats = [];
  for (const label of 'DE') seats.push(await company.join(label, 3, [activation]));
  for (const seat of seats) await company.ask(seat);
  for (const seat of seats) {
    // C never answers.
    await company.askForMinute(seat);
  }
  expectSame(company, 'DE', 4);
  expect(replicaOf(company, 'D').state.config).toEqual(next);
  expect([...replicaOf(company, 'D').certifiedFrameHead!.frame.collectedSigs!.keys()].sort())
    .toEqual([company.seat('D'), company.seat('E')].sort());
  // A replaced member that is behind gets nothing from the new board.
  const { outputs } = await receive(company, 'D', {
    kind: 'sync', signerId: company.seat('B'), height: 0, frameHash: 'genesis', askedAt: 1,
  });
  expect(outputs).toEqual([]);
});

test('a full state never lowers a seat, and only a seat of the active board gets it', async () => {
  const company = await openCompany('old');
  await signFrames(company, 2);
  const old = await answerOf(company, 'A', 'C', 0);
  expect(old.fullState).toBeDefined();
  await company.say('A', 'one more');
  const { certifiedFrameHead } = replicaOf(company, 'C');
  expect((await receive(company, 'C', old)).outcome).toMatchObject({ kind: 'noop' });
  expect(replicaOf(company, 'C').state.height).toBe(3);
  expect(replicaOf(company, 'C').certifiedFrameHead).toEqual(certifiedFrameHead!);

  const activation = company.activate(company.firstBoard, company.board(1n, { D: 1n }), { height: 5 });
  await company.observe(nodeOf(company, 'A'), [activation]);
  expect((await answerOf(company, 'A', 'C', 0)).fullState).toBeUndefined();
  expect((await answerOf(company, 'A', 'D', 0)).fullState).toBeDefined();
});

test('a changed state is refused one message at a time and nothing of it stays', async () => {
  const company = await openCompany('tampered');
  await signFrames(company, 3);
  const honest = await answerOf(company, 'A', 'C', 0);
  const fullState = honest.fullState!;
  const c = await company.join('C', 3, [], 4);
  const repack = (change: (state: Record<string, unknown>) => void): Uint8Array => {
    const raw = decodeBinaryPayload(fullState.snapshot) as { state: Record<string, unknown> };
    change(raw.state);
    return encodeBinaryPayload(raw);
  };
  const other = { ...honest.frame!, stateRoot: `0x${'11'.repeat(32)}` };
  const changed: Synced[] = [
    { ...honest, fullState: { ...fullState, snapshot: fullState.snapshot.slice(0, -7) } },
    { ...honest, fullState: { ...fullState, snapshot: new Uint8Array([1, 2, 3]) } },
    { ...honest, fullState: { ...fullState, snapshot: repack(state => { state['messages'] = []; }) } },
    { ...honest, fullState: { ...fullState, snapshot: repack(state => { state['height'] = 2; }) } },
    { ...honest, fullState: { ...fullState, snapshot: repack(state => { state['config'] = { ...state['config'] as object, threshold: 1n }; }) } },
    { ...honest, fullState: { ...fullState, hankos: new Map([[`0x${'22'.repeat(32)}`, honest.frame!.hankos![0]!]]) } },
    { ...honest, frame: other },
  ];
  const before = computeCanonicalEntityConsensusStateHash(c.replica.state);
  for (const [index, message] of changed.entries()) {
    expect([index, (await receive(company, 'C', message)).outcome])
      .toEqual([index, { kind: 'committed' }]);
    expect(computeCanonicalEntityConsensusStateHash(c.replica.state)).toBe(before);
    expect(c.replica.certifiedFrameHead).toBeUndefined();
  }
  // Two of three must sign a frame. With one signature the state proves nothing, whatever Hanko comes with it.
  const collectedSigs = new Map([...honest.frame!.collectedSigs!].slice(0, 1));
  await receive(company, 'C', { ...honest, frame: { ...honest.frame!, collectedSigs } });
  expect(c.replica.state.height).toBe(0);
  expect(c.replica.certifiedFrameHead).toBeUndefined();
  await receive(company, 'C', honest);
  expect(c.replica.state.height).toBe(3);
});

test('a board that comes back takes the full state that the board between signed', async () => {
  const company = await openCompany('came-back');
  const between = company.board(1n, { D: 1n });
  const first = company.activate(company.firstBoard, between, { height: 5 });
  const back = company.activate(between, company.firstBoard, { height: 6, boardEpoch: 2 });
  for (const label of 'AB') await company.observe(nodeOf(company, label), [first]);
  const d = await company.join('D', 0, [first]);
  await company.ask(d);
  // C has not seen the change, so it does not answer.
  await company.askForMinute(d);
  await company.say('D', 'signed by the board between');
  expect(d.replica.state.height).toBe(2);
  await company.observe(d, [back], 7);
  for (const label of 'AB') await company.observe(nodeOf(company, label), [back], 7);
  const answer = await answerOf(company, 'D', 'A', 0);
  await receive(company, 'A', answer);
  expect(replicaOf(company, 'A').state.height).toBe(2);
  expect(replicaOf(company, 'A').state.config).toEqual(between);
});

test('a seat refuses the state of a board that its own network never showed', async () => {
  const company = await openCompany('other-board');
  const [first, second] = [company.board(1n, { D: 1n }), company.board(1n, { E: 1n })];
  const toFirst = company.activate(company.firstBoard, first, { height: 5 });
  for (const label of 'ABC') await company.observe(nodeOf(company, label), [toFirst]);
  const d = await company.join('D', 0, [toFirst]);
  await company.ask(d);
  await company.say('D', 'signed by the first board');
  await company.observe(d, [company.activate(first, second, { height: 6, boardEpoch: 2 })]);
  const answer = await answerOf(company, 'D', 'E', 0);
  expect(answer.fullState).toBeDefined();
  // The network of E shows that its board replaced the founders. It knows no board of D.
  const e = await company.join('E', 0, [company.activate(company.firstBoard, second, { height: 5 })]);
  await receive(company, 'E', answer);
  expect(e.replica.state.height).toBe(0);
  expect(e.replica.certifiedFrameHead).toBeUndefined();
});

test('a seat that lost its device never contradicts a vote it gave before', async () => {
  const company = await openCompany('double-sign');
  // A makes one proposal, forgets it and makes another one in the same view.
  const [firstA, firstB] = [replicaOf(company, 'A'), replicaOf(company, 'B')];
  const proposeToC = async (message: string): Promise<EntityOutput> => {
    nodeOf(company, 'A').replica = firstA;
    nodeOf(company, 'B').replica = firstB;
    const isForC = ({ signerId, proposedFrame }: EntityOutput) => Boolean(proposedFrame) && signerId === company.seat('C');
    const { allOutputs } = await company.deliver(await company.command('A', company.chat('A', message)), { stopOnOutput: isForC });
    const proposal = allOutputs.find(isForC);
    if (!proposal) throw new Error('TEST_PROPOSAL_REQUIRED');
    return proposal;
  };
  const conflicting = await proposeToC('another proposal');
  const proposal = await proposeToC('the first proposal');
  expect(conflicting.proposedFrame!.hash).not.toBe(proposal.proposedFrame!.hash);
  const voted = await company.deliver([proposal], { stopOnOutput: ({ bftMessage }) => bftMessage?.kind === 'vote' });
  const [vote] = votesOf(company, 'C', voted.allOutputs);
  expect(vote).toBeDefined();
  // Only A heard the vote. Then the device is gone.
  await company.deliver([{ entityId, signerId: company.seat('A'), bftMessage: { kind: 'vote', vote: vote! } }], {
    lost: ({ signerId }) => signerId !== company.seat('A'),
  });
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 0, [], 4);

  const early = await company.deliver([conflicting], { lost: ({ signerId }) => signerId !== company.seat('C') });
  expect(votesOf(company, 'C', early.allOutputs)).toEqual([]);
  const synced = await company.ask(c);
  const late = await company.deliver([conflicting]);
  for (const later of votesOf(company, 'C', [...synced.allOutputs, ...late.allOutputs])) {
    if (later.height === vote!.height && later.view === vote!.view && later.phase === vote!.phase) {
      expect(later.frameHash).toBe(vote!.frameHash);
    }
  }
  expectSame(company, 'ABC', 1);
  expect(c.replica.certifiedFrameHead?.frame.hash).toBe(vote!.frameHash);
});

/** A certified frame that claims another height. */
const atHeight = (frame: EntityFrame, height: number): EntityFrame =>
  ({ ...frame, height, entityContext: { ...frame.entityContext, height } });

test('a frame without the commit certificate of its board holds nobody', async () => {
  const company = await openCompany('no-certificate');
  await signFrames(company, 3);
  const { fullState: _fullState, ...honest } = await answerOf(company, 'A', 'C', 0);
  const frame = honest.frame!;
  const { commitQC, ...prepared } = frame;
  const [entry, ...others] = frame.hashesToSign;
  const broken = `0x${'00'.repeat(65)}`;
  const frames: EntityFrame[] = [
    prepared,
    atHeight(prepared, Number.MAX_SAFE_INTEGER),
    atHeight(frame, 4),
    { ...frame, commitQC: { ...commitQC!, entityId: `0x${'33'.repeat(32)}` } },
    { ...frame, commitQC: { ...commitQC!, votes: new Map([...commitQC!.votes].map(([seat]) => [seat, broken])) } },
    { ...frame, commitQC: { ...commitQC!, votes: new Map([['', 'x']]) } },
    { ...frame, hashesToSign: [entry!, ...others.map(item => ({ ...item, hash: 'not a hash' }))] },
  ];
  const c = await company.join('C', 0, [], 4);
  for (const [index, forged] of frames.entries()) {
    await receive(company, 'C', { ...honest, frame: forged });
    const node = nodeOf(company, 'C');
    node.replica = (await applyEntityInput(node.env, node.replica, structuredClone({
      entityId, signerId: company.seat('C'), proposedFrame: forged,
    }))).workingReplica;
    expect([index, c.replica.memberSync?.signsFrom]).toEqual([index, 0]);
  }
});

test('the only frame of a founder counts at its own height, and the second director gets the full state after it', async () => {
  const company = createCompany('full-state:one-seat-height', 1n, { A: 1n });
  await company.observe(company.open('A'), [], 4);
  await signFrames(company, 1);
  const activation = company.activate(company.firstBoard, company.board(2n, { A: 1n, D: 1n }), { height: 5 });
  await company.observe(nodeOf(company, 'A'), [activation]);
  const { fullState: _fullState, ...honest } = await answerOf(company, 'A', 'D', 0);
  const d = await company.join('D', 0, [activation]);
  await receive(company, 'D', { ...honest, frame: atHeight(honest.frame!, Number.MAX_SAFE_INTEGER) });
  expect(d.replica.memberSync?.signsFrom).toBe(0);
  await receive(company, 'D', honest);
  expect(d.replica.memberSync?.signsFrom).toBe(1);
  // Nobody followed that frame, so only its header was kept and D cannot replay it. The new board needs D to sign.
  await company.askAll();
  expect(d.replica.state.height).toBeGreaterThan(1);
  expectSame(company, 'AD', d.replica.state.height);
});

test('a replaced sole director hands the company over to the next one, who did not follow it before', async () => {
  const company = createCompany('full-state:next-sole-director', 1n, { A: 1n });
  await company.observe(company.open('A'), [], 4);
  await signFrames(company, 2);
  const next = company.board(1n, { D: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  await company.observe(nodeOf(company, 'A'), [activation]);
  await company.ask(await company.join('D', 0, [activation]));
  await company.askAll();
  // D goes on from the last frame of A. A frame that brings in a board is signed by that board, so D signs this one.
  const { certifiedFrameHead: last, state: { height } } = replicaOf(company, 'A');
  const { certifiedFrameHead: first, memberSync, state } = replicaOf(company, 'D');
  expect(height).toBe(2);
  expect(state.height).toBe(height + 1);
  expect(first!.frame.parentFrameHash).toBe(last!.frame.hash);
  expect([...first!.frame.collectedSigs!.keys()]).toEqual([company.seat('D')]);
  expect(state.config).toEqual(next);
  expect(memberSync).toBeUndefined();
  await company.say('D', 'the next director signs alone');
  expect(replicaOf(company, 'D').state.height).toBe(height + 2);
});

test('a proven frame holds the seat also when its state is refused', async () => {
  const company = await openCompany('refused-state');
  await signFrames(company, 3);
  const honest = await answerOf(company, 'A', 'C', 0);
  const c = await company.join('C', 0, [], 4);
  await receive(company, 'C', { ...honest, fullState: { ...honest.fullState!, snapshot: new Uint8Array([1, 2, 3]) } });
  expect(c.replica.state.height).toBe(0);
  expect(c.replica.memberSync?.signsFrom).toBe(3);
});

test('an answer to an earlier question releases nobody', async () => {
  const company = await openCompany('late-answer');
  // Two members said that nothing is missing. The relay kept both answers while the seat lost its device.
  const early = [await answerOf(company, 'A', 'C', 0), await answerOf(company, 'B', 'C', 0)];
  await signFrames(company, 1);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 0, [], 4);
  await company.ask(c, { lost: ({ signerId }) => signerId !== company.seat('C') });
  for (const answer of early) await receive(company, 'C', answer);
  expect(c.replica.memberSync).toBeDefined();
  c.env.state.timestamp += 10_000;
  await company.ask(c);
  expectSame(company, 'ABC', 1);
});

test('one missing frame of the replaced board is replayed after its replacement', async () => {
  const company = await openCompany('one-missing');
  const away = company.goOffline('C');
  await signFrames(company, 1);
  company.goOnline(away);
  const next = company.board(2n, { C: 1n, B: 1n, A: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  for (const label of 'ABC') await company.observe(nodeOf(company, label), [activation]);
  await company.ask(away);
  expect(away.replica.state.height).toBeGreaterThanOrEqual(1);
  await company.askAll();
  expectSame(company, 'ABC', 2);
  expect(away.replica.state.config).toEqual(next);
});

test('an old answer that arrives before the first wake after a long pause ends no hold', async () => {
  const company = await openCompany('old-answer');
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 0, [], 4);
  const asked = c.env.state.timestamp;
  await company.ask(c, { lost: ({ signerId }) => signerId !== company.seat('C') });
  // A answers at once. Its message waits while the device of C sleeps, and the company signs on. A and C could sign together.
  const old = await answerOf(company, 'A', 'C', 0, asked);
  company.goOffline('C');
  await signFrames(company, 2);
  company.goOnline(c);
  c.env.state.timestamp += 70_000;
  await receive(company, 'C', old);
  expect(c.replica.memberSync).toBeDefined();
  await company.ask(c);
  expectSame(company, 'ABC', 2);
});

test('a state that takes longer than the next question still counts', async () => {
  const company = await openCompany('slow-state');
  await signFrames(company, 3);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 3, [], 4);
  const lost = ({ signerId }: EntityOutput) => signerId !== company.seat('C');
  const asked = c.env.state.timestamp;
  await company.ask(c, { lost });
  const slow = [];
  for (const label of 'AB') slow.push(await answerOf(company, label, 'C', 0, asked));
  for (let index = 0; index < 2; index++) {
    c.env.state.timestamp += 10_000;
    await company.ask(c, { lost });
  }
  for (const answer of slow) await receive(company, 'C', answer);
  expectSame(company, 'ABC', 3);
});

test('a seat released under the old board asks again when its watcher shows the next one', async () => {
  const company = await openCompany('late-watcher');
  const b = company.goOffline('B');
  const next = company.board(2n, { C: 1n, A: 1n, B: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  const opening = [];
  for (const label of 'AC') opening.push(...await company.observe(nodeOf(company, label), [activation]));
  await company.deliver(opening);
  await company.askAll();
  await company.say('C', 'signed by the new board');
  expectSame(company, 'AC', 2);
  const known = replicaOf(company, 'A').state.prevFrameHash;

  // C lost its device and B returns. The watcher of neither shows the new board yet, so A can prove nothing to them.
  await closeInfraDb(nodeOf(company, 'C').env);
  company.goOnline(b);
  const c = await company.join('C', 0, [], 4);
  await company.askAll();
  expect(c.replica.memberSync).toBeUndefined();

  const late = [...await company.observe(b, [activation]), ...await company.observe(c, [activation])];
  await company.deliver(late);
  // A is slow, so B and C hear only each other. But the lost device of C signed the first frame of this board with A.
  const a = company.goOffline('A');
  await company.askAll();
  for (const { replica } of [b, c]) {
    expect(replica.memberSync).toBeDefined();
    expect(replica.state.height).toBe(0);
  }
  company.goOnline(a);
  await company.askAll();
  expectSame(company, 'ABC', 2);
  expect(c.replica.state.prevFrameHash).toBe(known);
});

/** A founder whose company has two frames of its own and then a second director on a 1-of-2 board. */
const openFounder = async (seed: string) => {
  const company = createCompany(`full-state:${seed}`, 1n, { A: 1n });
  const a = company.open('A');
  await company.observe(a, [], 4);
  await signFrames(company, 2);
  const activation = company.activate(company.firstBoard, company.board(1n, { A: 1n, B: 1n }), { height: 5 });
  await company.deliver(await company.observe(a, [activation]));
  return { a, activation, company };
};

test('a founder who kept the device waits for nobody when a second director comes', async () => {
  const { a, company } = await openFounder('founder');
  // The founder was the whole board, so no other device can know a frame of it.
  await company.ask(a);
  expect(a.replica.memberSync).toBeUndefined();
  expect(a.replica.state.height).toBeGreaterThanOrEqual(3);
});

test.each([
  ['a backup', holdRestoredSeats],
  ['a recording', enqueueRestoredBoardSync],
])('a founder restored from %s signs nothing before the watcher shows the second director', async (name, restore) => {
  const { a, activation, company } = await openFounder(name);
  await company.join('B', 2, [activation]);
  await company.askAll();
  const { height } = nodeOf(company, 'B').replica.state;
  expectSame(company, 'AB', height);

  await closeInfraDb(a.env);
  const restored = company.open('A');
  restored.env.state.timestamp = nodeOf(company, 'B').env.state.timestamp;
  restored.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, restored.replica);
  restore(restored.env);
  await company.deliver(restored.env.runtimeMempool?.entityInputs ?? []);
  // The first pages end before the block that added B.
  await company.deliver(await company.observe(restored, [], 4));
  await company.say('A', 'too early');
  expect(restored.replica.state.height).toBe(0);
  await company.deliver(await company.observe(restored, [activation]));
  expect(restored.replica.state.height).toBe(0);
  await company.askAll();
  expectSame(company, 'AB', nodeOf(company, 'B').replica.state.height);
  expect(restored.replica.state.height).toBeGreaterThanOrEqual(height);
});

test('a second hold of the same seat keeps the height that was proven', async () => {
  const company = await openCompany('hold-twice');
  const { env, replica } = nodeOf(company, 'C');
  env.state.eReplicas.set(`${entityId}:${company.seat('C')}`, replica);
  replica.memberSync = { signsFrom: 7, answers: new Map() };
  holdRestoredSeats(env);
  expect(replica.memberSync.signsFrom).toBe(7);
});

test('a member that reconnects again and again does not make the seat wait longer', async () => {
  const company = await openCompany('reconnects');
  const answer = (askedAt: number) => answerOf(company, 'A', 'C', 0, askedAt);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 0, [], 4);
  const lost = ({ signerId }: EntityOutput) => signerId !== company.seat('C');
  const asked = c.env.state.timestamp;
  await company.ask(c, { lost });
  for (let index = 0; index < 5; index++) {
    c.env.state.timestamp += 10_000;
    const { workingReplica, outputs } = await applyEntityInput(c.env, c.replica, {
      entityId, signerId: company.seat('C'), bftMessage: { kind: 'sync', signerId: company.seat('A'), ask: true },
    });
    c.replica = workingReplica;
    await company.deliver(outputs, { lost });
    await company.ask(c, { lost });
  }
  expect(c.replica.memberSync?.asked).toEqual({ since: asked, last: asked + 50_000, times: 6 });
  await receive(company, 'C', await answer(asked));
  expect([...c.replica.memberSync!.answers.keys()]).toEqual([company.seat('A')]);
  c.env.state.timestamp = asked + 60_000;
  await company.ask(c, { lost });
  expect(c.replica.memberSync).toBeUndefined();
});

test('a wake that was queued before a connection started the series is no second question', async () => {
  const company = await openCompany('queued-wake');
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 0, [], 4);
  const lost = ({ signerId }: EntityOutput) => signerId !== company.seat('C');
  const now = c.env.state.timestamp;
  await company.deliver([
    boardSyncInput(entityId, company.seat('C'), company.seat('A')) as EntityOutput, company.askOrder(c),
  ], { lost });
  expect(c.replica.memberSync?.asked).toEqual({ since: now, last: now, times: 1 });
  c.env.state.timestamp += 9_999;
  await company.ask(c, { lost });
  expect(c.replica.memberSync?.asked?.times).toBe(1);
  c.env.state.timestamp += 1;
  await company.ask(c, { lost });
  expect(c.replica.memberSync?.asked).toEqual({ since: now, last: now + 10_000, times: 2 });
});

test('a board that was replaced and came back in one page makes its seats ask', async () => {
  const company = await openCompany('back-in-one-page');
  await signFrames(company, 2);
  const between = company.board(1n, { D: 1n });
  const first = company.activate(company.firstBoard, between, { height: 5 });
  const back = company.activate(between, company.firstBoard, { height: 6, boardEpoch: 2 });
  // The watcher of C does not show the board between. A and B hand it the full state.
  for (const label of 'AB') await company.observe(nodeOf(company, label), [first]);
  const d = await company.join('D', 2, [first]);
  await company.askAll();
  await company.say('D', 'signed by the board between');
  expect(d.replica.state.height).toBe(4);
  await company.observe(d, [back], 7);

  // B and D cannot be reached when the watcher of C shows both changes at once.
  const away = ['B', 'D'].map(company.goOffline);
  await company.deliver([
    ...await company.observe(nodeOf(company, 'A'), [back], 7),
    ...await company.observe(nodeOf(company, 'C'), [first, back], 7),
  ]);
  await company.say('A', 'would contradict the frame of D');
  await company.askAll();
  for (const label of 'AC') expect(replicaOf(company, label).state.height).toBe(2);
  away.forEach(company.goOnline);
  await company.observe(nodeOf(company, 'B'), [back], 7);
  await company.askAll();
  for (const label of 'AC') expect(replicaOf(company, label).state.height).toBeGreaterThanOrEqual(4);
  expect(replicaOf(company, 'A').state.config).toEqual(company.firstBoard);
});

test('a restored seat with nobody to ask signs after its first question', async () => {
  const company = createCompany('full-state:alone', 1n, { A: 1n });
  const a = company.open('A');
  a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, a.replica);
  holdRestoredSeats(a.env);
  await company.observe(a, [], 4);
  await company.say('A', 'too early');
  expect(a.replica.state.height).toBe(0);
  // The Runtime is not woken for the queue: it would turn without a pause and never read the chain that ends the hold.
  const wakes = () => {
    a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, a.replica);
    return collectReplicaMempoolWakeInputs(a.env).entityInputs.length;
  };
  expect(a.replica.mempool).toHaveLength(1);
  expect(wakes()).toBe(0);
  // Nor does a wake that waited in the queue when the hold began keep the seat from asking.
  const wake: EntityTx = { type: 'scheduledWake', data: { version: 1, proposerSignerId: company.seat('A'), dueAt: 1, jobs: [] } };
  a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, { ...a.replica, mempool: [...a.replica.mempool, wake] });
  refreshScheduledWakeIndex(a.env);
  expect(createDueScheduledWakeInputs(a.env, a.env.state.timestamp)).toEqual([company.askOrder(a)]);
  await company.ask(a);
  expect(a.replica.memberSync).toBeUndefined();
  await company.say('A', 'signed');
  expect(a.replica.state.height).toBeGreaterThan(0);
});

test('what a person asks for on a restored seat gets its number after the commands that this device has forgotten', async () => {
  const company = await openCompany('forgotten-commands');
  for (const message of ['one', 'two']) await company.say('B', message);
  await company.join('B', 0, [], 4);
  const action = { type: 'collective_message' as const, data: { message: 'four' } };
  const requests: EntityTx[] = [
    company.chat('B', 'three'), { type: 'propose', data: { proposer: company.seat('B'), action } },
  ];
  for (const request of requests) {
    const sent = await company.command('B', request);
    expect(sent.flatMap(({ entityTxs }) => entityTxs ?? [])).toEqual([]);
  }
  // The checks of a free seat hold here too, and a refused request leaves nothing behind.
  await expect(company.command('B', company.chat('A', 'in the name of another member'))).rejects.toThrow();
  expect(replicaOf(company, 'B').mempool).toEqual(requests);
  await company.askAll();
  const { entityCommandNonces, proposals } = replicaOf(company, 'A').state;
  expect([...proposals.values()].map(proposal => proposal.action)).toEqual([action]);
  expect(entityCommandNonces!.bySigner.get(company.seat('B'))!.nonce).toBe(4n);
  expect(replicaOf(company, 'B').mempool).toEqual([]);
});

test('a request that waited on a restored seat is refused aloud when the seat has left the board', async () => {
  const company = createCompany('full-state:request-after-board', 1n, { A: 1n, B: 1n });
  const activation = company.activate(company.firstBoard, company.board(1n, { A: 1n }), { height: 5 });
  for (const label of 'AB') await company.observe(company.open(label), [activation]);
  await company.askAll();
  await company.submit('A', { type: 'setObservers', data: { observers: [company.seat('B')] } });
  const b = await company.join('B', 0, [], 4);
  await company.command('B', company.chat('B', 'too late'));
  await company.observe(b, [activation]);
  await receive(company, 'B', company.askOrder(b).bftMessage!);
  const answer = await answerOf(company, 'A', 'B', 0, b.env.state.timestamp);
  const { candidateEffects } = await receive(company, 'B', answer);
  expect(b.replica.memberSync).toBeUndefined();
  expect(b.replica.mempool).toEqual([]);
  expect(candidateEffects).toContainEqual(expect.objectContaining({
    eventName: 'CommandRefused',
    data: expect.objectContaining({ txType: 'chat', reason: `ENTITY_COMMAND_AUTHOR_NOT_ON_BOARD:${company.seat('B')}` }),
  }));
});

test('a replaced member does not go on asking', async () => {
  const company = await openCompany('replaced');
  const activation = company.activate(company.firstBoard, company.board(1n, { A: 1n }), { height: 5 });
  const b = nodeOf(company, 'B');
  b.replica.memberSync = { signsFrom: 0, answers: new Map() };
  expect(getMemberSyncDueAt(b.env, b.replica)).toBe(0);
  await company.observe(b, [activation]);
  expect(getMemberSyncDueAt(b.env, b.replica)).toBeNull();
});
