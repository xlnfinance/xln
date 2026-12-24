import { afterEach, expect, test } from 'bun:test';

import { applyEntityInput } from '../../entity/consensus';
import { getMemberSyncDueAt, holdRestoredSeats } from '../../entity/consensus/authority/member-sync';
import { computeCanonicalEntityConsensusStateHash } from '../../entity/consensus/state-root';
import type { EntityBftMessage, EntityFrame, EntityOutput } from '../../entity/types';
import { entityBooksCodec } from '../../node/storage/recovery/checkpoint';
import { decodeBinaryPayload, encodeBinaryPayload } from '../../protocol/serialization/binary-codec';
import { closeInfraDb } from '../../runtime';
import { boardSyncInput, enqueueRestoredBoardSync } from '../../runtime/delivery/topology/board-sync';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../runtime/mempool/scheduled-wake';
import { collectReplicaMempoolWakeInputs } from '../../runtime/mempool/work';
import type { EntityTx } from '../../types/entity-tx';
import { createCompany, registeredEntityId as entityId } from '../helpers/jurisdiction/board-activation';

type Company = ReturnType<typeof createCompany>;
type Synced = Extract<EntityBftMessage, { kind: 'synced' }>;

const companies: Company[] = [];
afterEach(async () => {
  for (const { nodes } of companies.splice(0)) for (const { env } of nodes.values()) await closeInfraDb(env);
});

const nodeOf = (company: Company, label: string) => company.nodes.get(company.seat(label))!;
const replicaOf = (company: Company, label: string) => nodeOf(company, label).replica;

const command = async (company: Company, label: string, message: string) => {
  const node = nodeOf(company, label);
  const signerId = company.seat(label);
  return applyEntityInput(node.env, node.replica, {
    entityId, signerId, entityTxs: [{ type: 'chat', data: { from: signerId, message } }],
  });
};
const say = async (company: Company, label: string, message: string): Promise<void> => {
  const result = await command(company, label, message);
  nodeOf(company, label).replica = result.workingReplica;
  await company.deliver(result.outputs);
};

/** A 2-of-3 company whose seats have all read the network up to block 4 and signed nothing yet. */
const openCompany = async (seed: string, labels = 'ABC'): Promise<Company> => {
  const company = createCompany(`books:${seed}`, 2n, { A: 1n, B: 1n, C: 1n });
  companies.push(company);
  const opening = [];
  for (const label of labels) opening.push(...await company.observe(company.open(label), [], 4));
  await company.deliver(opening);
  return company;
};

const signFrames = async (company: Company, count: number): Promise<void> => {
  for (let index = 1; index <= count; index++) await say(company, 'A', `frame ${index}`);
};

const expectSame = (company: Company, labels: string, height: number): void => {
  const replicas = [...labels].map(label => replicaOf(company, label));
  expect(replicas.map(({ state }) => state.height)).toEqual(replicas.map(() => height));
  expect(new Set(replicas.map(({ state }) => computeCanonicalEntityConsensusStateHash(state))).size).toBe(1);
  expect(new Set(replicas.map(({ certifiedFrameHead }) => certifiedFrameHead?.frame.hash)).size).toBe(1);
  expect(replicas.map(({ memberSync }) => memberSync)).toEqual(replicas.map(() => undefined));
};

/** What `from` answers to seat `to`, which says that its last frame is at `height`. */
const answerOf = async (
  company: Company, from: string, to: string, height: number, booksCodec = entityBooksCodec, askedAt = 1,
): Promise<Synced> => {
  const node = nodeOf(company, from);
  const { outputs } = await applyEntityInput(node.env, node.replica, {
    entityId, signerId: company.seat(from), bftMessage: { kind: 'sync', signerId: company.seat(to), height, askedAt },
  }, { booksCodec });
  const message = outputs.find(({ bftMessage }) => bftMessage?.kind === 'synced')?.bftMessage;
  if (message?.kind !== 'synced') throw new Error('TEST_ANSWER_REQUIRED');
  return message;
};

const receive = async (company: Company, label: string, bftMessage: EntityBftMessage) => {
  const node = nodeOf(company, label);
  const result = await applyEntityInput(node.env, node.replica, structuredClone({
    entityId, signerId: company.seat(label), bftMessage,
  }), { booksCodec: entityBooksCodec });
  node.replica = result.workingReplica;
  return result;
};

const votesOf = (company: Company, label: string, outputs: readonly EntityOutput[]) => outputs.flatMap(({ bftMessage }) =>
  bftMessage?.kind === 'vote' && bftMessage.vote.voterId.toLowerCase() === company.seat(label) ? [bftMessage.vote] : []);

test('a seat that missed three frames gets the books and signs the next frame', async () => {
  const company = await openCompany('behind');
  const away = nodeOf(company, 'C');
  company.nodes.delete(company.seat('C'));
  await signFrames(company, 3);
  expect(away.replica.state.height).toBe(0);
  company.nodes.set(company.seat('C'), away);
  // It is only behind, not held: it asks when a member connects.
  await company.deliver([boardSyncInput(entityId, company.seat('C'), company.seat('A')) as EntityOutput]);
  expectSame(company, 'ABC', 3);
  // B is gone now, so the company goes on only if C signs.
  company.nodes.delete(company.seat('B'));
  await say(company, 'A', 'signed by A and C');
  expectSame(company, 'AC', 4);
});

test('a finished frame with a gap before it makes the seat ask for the books', async () => {
  const company = await openCompany('gap');
  const away = nodeOf(company, 'C');
  company.nodes.delete(company.seat('C'));
  await signFrames(company, 2);
  company.nodes.set(company.seat('C'), away);
  await company.deliver([{ entityId, signerId: company.seat('C'), proposedFrame: replicaOf(company, 'A').certifiedFrameHead!.frame }]);
  expect(away.replica.memberSync).toMatchObject({ signsFrom: 2 });
  await company.ask(away);
  expectSame(company, 'ABC', 2);
});

test('a seat that lost its device signs again only with the books, and the company needs its signature', async () => {
  const company = await openCompany('lost', 'AC');
  await signFrames(company, 3);
  expectSame(company, 'AC', 3);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 3, [], 4);
  await company.ask(c);
  // B never answers. The seat has the books, but it still waits one minute for B.
  expect(c.replica.state.height).toBe(3);
  expect(c.replica.memberSync).toBeDefined();
  await company.askForMinute(c);
  expectSame(company, 'AC', 3);
  await say(company, 'A', 'both seats sign');
  expectSame(company, 'AC', 4);
});

test('a new board takes over with the books from a member of the old one', async () => {
  const company = await openCompany('new-board');
  await signFrames(company, 3);
  const next = company.board(2n, { D: 1n, E: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  for (const label of 'ABC') await company.observe(nodeOf(company, label), [activation]);
  // One old member is enough.
  for (const label of 'BC') company.nodes.delete(company.seat(label));
  const seats = [];
  for (const label of 'DE') seats.push(await company.join(label, 3, [activation]));
  for (const seat of seats) await company.ask(seat);
  for (const seat of seats) {
    // B and C never answer.
    await company.askForMinute(seat);
  }
  expectSame(company, 'DE', 4);
  expect(replicaOf(company, 'D').state.config).toEqual(next);
  expect([...replicaOf(company, 'D').certifiedFrameHead!.frame.collectedSigs!.keys()].sort())
    .toEqual([company.seat('D'), company.seat('E')].sort());
  // A replaced member that is behind gets nothing from the new board.
  const { outputs } = await receive(company, 'D', { kind: 'sync', signerId: company.seat('B'), height: 0, askedAt: 1 });
  expect(outputs).toEqual([]);
});

test('books never lower a seat, and only a seat of the active board gets them', async () => {
  const company = await openCompany('old');
  await signFrames(company, 2);
  const old = await answerOf(company, 'A', 'C', 0);
  expect(old.books).toBeDefined();
  await say(company, 'A', 'one more');
  const { certifiedFrameHead } = replicaOf(company, 'C');
  expect((await receive(company, 'C', old)).outcome).toMatchObject({ kind: 'noop' });
  expect(replicaOf(company, 'C').state.height).toBe(3);
  expect(replicaOf(company, 'C').certifiedFrameHead).toEqual(certifiedFrameHead!);

  const activation = company.activate(company.firstBoard, company.board(1n, { D: 1n }), { height: 5 });
  await company.observe(nodeOf(company, 'A'), [activation]);
  expect((await answerOf(company, 'A', 'C', 0)).books).toBeUndefined();
  expect((await answerOf(company, 'A', 'D', 0)).books).toBeDefined();
});

test('changed books are refused one message at a time and nothing of them stays', async () => {
  const company = await openCompany('tampered');
  await signFrames(company, 3);
  const honest = await answerOf(company, 'A', 'C', 0);
  const books = honest.books!;
  const c = await company.join('C', 3, [], 4);
  const repack = (change: (state: Record<string, unknown>) => void): Uint8Array => {
    const raw = decodeBinaryPayload(books.snapshot) as { state: Record<string, unknown> };
    change(raw.state);
    return encodeBinaryPayload(raw);
  };
  const other = { ...honest.frame!, stateRoot: `0x${'11'.repeat(32)}` };
  const changed: Synced[] = [
    { ...honest, books: { ...books, snapshot: books.snapshot.slice(0, -7) } },
    { ...honest, books: { ...books, snapshot: new Uint8Array([1, 2, 3]) } },
    { ...honest, books: { ...books, snapshot: repack(state => { state['messages'] = []; }) } },
    { ...honest, books: { ...books, snapshot: repack(state => { state['height'] = 2; }) } },
    { ...honest, books: { ...books, snapshot: repack(state => { state['config'] = { ...state['config'] as object, threshold: 1n }; }) } },
    { ...honest, books: { ...books, hankos: new Map([[`0x${'22'.repeat(32)}`, honest.frame!.hankos![0]!]]) } },
    { ...honest, frame: other },
  ];
  const before = computeCanonicalEntityConsensusStateHash(c.replica.state);
  for (const [index, message] of changed.entries()) {
    expect([index, (await receive(company, 'C', message)).outcome])
      .toEqual([index, { kind: 'committed' }]);
    expect(computeCanonicalEntityConsensusStateHash(c.replica.state)).toBe(before);
    expect(c.replica.certifiedFrameHead).toBeUndefined();
  }
  // Two of three must sign a frame. With one signature its books prove nothing, whatever Hanko comes with them.
  const collectedSigs = new Map([...honest.frame!.collectedSigs!].slice(0, 1));
  await receive(company, 'C', { ...honest, frame: { ...honest.frame!, collectedSigs } });
  expect(c.replica.state.height).toBe(0);
  expect(c.replica.certifiedFrameHead).toBeUndefined();
  await receive(company, 'C', honest);
  expect(c.replica.state.height).toBe(3);
});

test('a board that comes back takes the books that the board between signed', async () => {
  const company = await openCompany('came-back');
  const between = company.board(1n, { D: 1n });
  const first = company.activate(company.firstBoard, between, { height: 5 });
  const back = company.activate(between, company.firstBoard, { height: 6, boardEpoch: 2 });
  const d = await company.join('D', 0, [first]);
  await company.ask(d);
  // The old members have not seen the change, so none of them answers.
  await company.askForMinute(d);
  await say(company, 'D', 'signed by the board between');
  expect(d.replica.state.height).toBe(2);
  await company.observe(d, [back], 7);
  for (const label of 'ABC') await company.observe(nodeOf(company, label), [first, back], 7);
  const answer = await answerOf(company, 'D', 'A', 0);
  await receive(company, 'A', answer);
  expect(replicaOf(company, 'A').state.height).toBe(2);
  expect(replicaOf(company, 'A').state.config).toEqual(between);
});

test('a seat whose network shows another board refuses the books', async () => {
  const company = await openCompany('other-board');
  await signFrames(company, 3);
  const [first, second] = [company.board(1n, { D: 1n }), company.board(1n, { E: 1n })];
  const activations = [
    company.activate(company.firstBoard, first, { height: 5 }),
    company.activate(first, second, { height: 6, boardEpoch: 2 }),
  ];
  // The member that serves has seen only the first change.
  await company.observe(nodeOf(company, 'A'), activations.slice(0, 1));
  const answer = await answerOf(company, 'A', 'D', 0);
  expect(answer.books).toBeDefined();
  const e = await company.join('E', 0, activations);
  await receive(company, 'E', { ...answer, signerId: company.seat('D') });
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
    const result = await command(company, 'A', message);
    nodeOf(company, 'A').replica = result.workingReplica;
    const { allOutputs } = await company.deliver(result.outputs, { stopOnOutput: isForC });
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
  const { books: _books, ...honest } = await answerOf(company, 'A', 'C', 0);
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

test('the certified frame of a one-seat board counts only at its own height', async () => {
  const company = createCompany('books:one-seat-height', 1n, { A: 1n });
  companies.push(company);
  await company.observe(company.open('A'), [], 4);
  await signFrames(company, 2);
  const activation = company.activate(company.firstBoard, company.board(2n, { A: 1n, D: 1n }), { height: 5 });
  await company.observe(nodeOf(company, 'A'), [activation]);
  const { books: _books, ...honest } = await answerOf(company, 'A', 'D', 0);
  const d = await company.join('D', 0, [activation]);
  await receive(company, 'D', { ...honest, frame: atHeight(honest.frame!, Number.MAX_SAFE_INTEGER) });
  expect(d.replica.memberSync?.signsFrom).toBe(0);
  await receive(company, 'D', honest);
  expect(d.replica.memberSync?.signsFrom).toBe(2);
});

test('a proven frame holds the seat also when its books are refused', async () => {
  const company = await openCompany('refused-books');
  await signFrames(company, 3);
  const honest = await answerOf(company, 'A', 'C', 0);
  const c = await company.join('C', 0, [], 4);
  await receive(company, 'C', { ...honest, books: { ...honest.books!, snapshot: new Uint8Array([1, 2, 3]) } });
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
  const away = nodeOf(company, 'C');
  company.nodes.delete(company.seat('C'));
  await signFrames(company, 1);
  company.nodes.set(company.seat('C'), away);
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
  const old = await answerOf(company, 'A', 'C', 0, entityBooksCodec, asked);
  company.nodes.delete(company.seat('C'));
  await signFrames(company, 2);
  company.nodes.set(company.seat('C'), c);
  c.env.state.timestamp += 70_000;
  await receive(company, 'C', old);
  expect(c.replica.memberSync).toBeDefined();
  await company.ask(c);
  expectSame(company, 'ABC', 2);
});

test('books that take longer than the next question still count', async () => {
  const company = await openCompany('slow-books');
  await signFrames(company, 3);
  await closeInfraDb(nodeOf(company, 'C').env);
  const c = await company.join('C', 3, [], 4);
  const lost = ({ signerId }: EntityOutput) => signerId !== company.seat('C');
  const asked = c.env.state.timestamp;
  await company.ask(c, { lost });
  const slow = [];
  for (const label of 'AB') slow.push(await answerOf(company, label, 'C', 0, entityBooksCodec, asked));
  for (let index = 0; index < 2; index++) {
    c.env.state.timestamp += 10_000;
    await company.ask(c, { lost });
  }
  for (const answer of slow) await receive(company, 'C', answer);
  expectSame(company, 'ABC', 3);
});

test('a seat released under the old board asks again when its watcher shows the next one', async () => {
  const company = await openCompany('late-watcher');
  const b = nodeOf(company, 'B');
  company.nodes.delete(company.seat('B'));
  const next = company.board(2n, { C: 1n, A: 1n, B: 1n });
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  const opening = [];
  for (const label of 'AC') opening.push(...await company.observe(nodeOf(company, label), [activation]));
  await company.deliver(opening);
  await company.askAll();
  await say(company, 'C', 'signed by the new board');
  expectSame(company, 'AC', 2);
  const known = replicaOf(company, 'A').state.prevFrameHash;

  // C lost its device and B returns. The watcher of neither shows the new board yet, so A can prove nothing to them.
  await closeInfraDb(nodeOf(company, 'C').env);
  company.nodes.set(company.seat('B'), b);
  const c = await company.join('C', 0, [], 4);
  await company.askAll();
  expect(c.replica.memberSync).toBeUndefined();

  const late = [...await company.observe(b, [activation]), ...await company.observe(c, [activation])];
  await company.deliver(late);
  await company.askAll();
  expectSame(company, 'ABC', 2);
  expect(c.replica.state.prevFrameHash).toBe(known);
});

/** A founder whose company has two frames of its own and then a second director on a 1-of-2 board. */
const openFounder = async (seed: string) => {
  const company = createCompany(`books:${seed}`, 1n, { A: 1n });
  companies.push(company);
  const a = company.open('A');
  await company.observe(a, [], 4);
  await signFrames(company, 2);
  const activation = company.activate(company.firstBoard, company.board(1n, { A: 1n, B: 1n }), { height: 5 });
  await company.deliver(await company.observe(a, [activation]));
  return { a, activation, company };
};

test('a founder waits one minute for a second director whose device is silent', async () => {
  const { a, company } = await openFounder('founder');
  await company.ask(a);
  for (let index = 0; index < 5; index++) {
    a.env.state.timestamp += 10_000;
    await company.ask(a);
  }
  a.env.state.timestamp += 9_999;
  await say(company, 'A', 'too early');
  expect(a.replica.state.height).toBe(2);
  a.env.state.timestamp += 1;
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
  await say(company, 'A', 'too early');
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
  const answer = (askedAt: number) => answerOf(company, 'A', 'C', 0, entityBooksCodec, askedAt);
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
  // Only the watcher of B shows the board between, so B hands it the books.
  await company.observe(nodeOf(company, 'B'), [first]);
  const d = await company.join('D', 2, [first]);
  await company.askAll();
  await say(company, 'D', 'signed by the board between');
  expect(d.replica.state.height).toBe(4);
  await company.observe(d, [back], 7);

  // B and D cannot be reached when the watchers of A and C show both changes at once.
  const b = nodeOf(company, 'B');
  for (const label of 'BD') company.nodes.delete(company.seat(label));
  const outputs = [];
  for (const label of 'AC') outputs.push(...await company.observe(nodeOf(company, label), [first, back], 7));
  await company.deliver(outputs);
  await say(company, 'A', 'would contradict the frame of D');
  for (const label of 'AC') expect(replicaOf(company, label).state.height).toBe(2);
  await company.observe(b, [back], 7);
  for (const node of [b, d]) company.nodes.set(node.replica.signerId, node);
  await company.askAll();
  for (const label of 'AC') expect(replicaOf(company, label).state.height).toBeGreaterThanOrEqual(4);
  expect(replicaOf(company, 'A').state.config).toEqual(company.firstBoard);
});

test('a restored seat with nobody to ask signs after its first question', async () => {
  const company = createCompany('books:alone', 1n, { A: 1n });
  companies.push(company);
  const a = company.open('A');
  a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, a.replica);
  holdRestoredSeats(a.env);
  await company.observe(a, [], 4);
  await say(company, 'A', 'too early');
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
  await say(company, 'A', 'signed');
  expect(a.replica.state.height).toBeGreaterThan(0);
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
