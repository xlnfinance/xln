import { afterEach, expect, test } from 'bun:test';

import { applyEntityInput } from '../../entity/consensus';
import { getConfirmedObservers } from '../../entity/consensus/authority/board-seats';
import { holdRestoredSeats } from '../../entity/consensus/authority/member-sync';
import { getEntityLeaderTimeoutMs } from '../../entity/consensus/leader';
import { computeCanonicalEntityConsensusStateHash } from '../../entity/consensus/state-root';
import type { EntityInput, EntityOutput } from '../../entity/types';
import { fullStateCodec } from '../../node/storage/recovery/checkpoint';
import { closeInfraDb, validateRuntimeInputAdmission } from '../../runtime';
import { boardSyncInput } from '../../runtime/delivery/topology/board-sync';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../runtime/mempool/scheduled-wake';
import { closeCompanies, createCompany, registeredEntityId as entityId } from '../helpers/jurisdiction/board-activation';

type Company = ReturnType<typeof createCompany>;
type Node = ReturnType<Company['nodeOf']>;

const DAY = 24 * 60 * 60 * 1_000;
/** The registry keeps a replaced board valid for seven days, so the events of these tests name this moment. */
const activatedAt = 1_700_000_000_000;

afterEach(closeCompanies);

const seatsOf = (labels: string): Record<string, bigint> => Object.fromEntries([...labels].map(label => [label, 1n]));

const expectSame = (company: Company, labels: string): void => {
  const replicas = [...labels].map(label => company.nodeOf(label).replica);
  expect(replicas.map(({ memberSync }) => memberSync)).toEqual(replicas.map(() => undefined));
  expect(new Set(replicas.map(({ state }) => computeCanonicalEntityConsensusStateHash(state))).size).toBe(1);
};

/** The wallet of this person sends a command to the company. */
const sendFromWallet = (company: Company, label: string) => (): void => {
  const { env, replica } = company.nodeOf(label);
  env.state.eReplicas.set(`${entityId}:${replica.signerId}`, replica);
  env.infrastructure = { ...env.infrastructure, lifecyclePhase: 'running' };
  validateRuntimeInputAdmission(env, {
    runtimeTxs: [], entityInputs: [{ entityId, signerId: replica.signerId, entityTxs: [company.chat(label, 'my own command')] }],
  });
};

/** The first of these directors proposes the list of observers and the others vote for it. */
const setObservers = async (company: Company, directors: string, observers: string): Promise<void> => {
  const [first, ...others] = directors;
  await company.submit(first!, { type: 'setObservers', data: { observers: [...observers].map(company.seat).sort() } });
  for (const label of others) {
    const proposalId = [...company.nodeOf(label).replica.state.proposals.keys()].at(-1)!;
    await company.submit(label, { type: 'vote', data: { proposalId, voter: company.seat(label), choice: 'yes' } });
  }
};

/** A company of one director, or of three who need two, with observers whose devices have the full state. */
const openCompany = async (seed: string, directors: 'A' | 'ABC', observers: string): Promise<Company> => {
  const threshold = directors === 'A' ? 1 : 2;
  const company = createCompany(`observers:${seed}`, BigInt(threshold), seatsOf(directors));
  const opening = [];
  for (const label of directors) opening.push(...await company.observe(company.open(label), [], 4));
  await company.deliver(opening);
  await setObservers(company, directors.slice(0, threshold), observers);
  for (const label of observers) await company.ask(await company.join(label, 1, [], 4));
  await company.say('A', 'everybody gets this frame');
  expectSame(company, directors + observers);
  return company;
};

/** Two more frames that nobody gets whose device is away. */
const signOn = async (company: Company): Promise<void> => {
  for (const message of ['unseen', 'also unseen']) await company.say('A', message);
};

const expectHeld = (nodes: readonly Node[], height: number): void => {
  for (const { replica } of nodes) {
    expect(replica.memberSync).toBeDefined();
    expect(replica.state.height).toBe(height);
  }
};

/** The new board signed its first frame on top of the last one of the board before it. */
const expectNextFrame = ({ replica }: Node, last: Node): void => {
  expect(replica.memberSync).toBeUndefined();
  expect(replica.state.height).toBe(last.replica.state.height + 1);
  expect(replica.certifiedFrameHead?.frame.parentFrameHash).toBe(last.replica.state.prevFrameHash!);
};

test('an observer follows every frame, and a director sees that his device has the full state', async () => {
  const company = await openCompany('follows', 'A', 'X');
  const a = company.nodeOf('A');
  const confirmed = () => getConfirmedObservers(a.replica, a.env.state.timestamp);
  /** What the wallet of a director does when it opens the list of observers. */
  const askAgain = () => company.deliver([boardSyncInput(entityId, company.seat('A'), company.seat('X')) as EntityOutput]);
  await askAgain();
  expect(confirmed()).toEqual([company.seat('X')]);

  const x = company.goOffline('X');
  await company.say('A', 'the observer is away');
  a.env.state.timestamp += DAY + 1;
  await askAgain();
  expect(confirmed()).toEqual([]);

  company.goOnline(x);
  await askAgain();
  expect(confirmed()).toEqual([company.seat('X')]);
  expectSame(company, 'AX');
});

test('an observer gives the full state to a slower observer, and to the founder whose backup is old', async () => {
  const company = await openCompany('gives-back', 'A', 'XY');
  const connect = (label: string, other: string) =>
    company.deliver([boardSyncInput(entityId, company.seat(label), company.seat(other)) as EntityOutput]);
  const { replica: backup } = company.nodeOf('A');
  const y = company.goOffline('Y');
  await signOn(company);
  const a = company.goOffline('A');
  company.goOnline(y);
  await connect('Y', 'X');
  expectSame(company, 'XY');

  a.replica = backup;
  a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, backup);
  holdRestoredSeats(a.env);
  company.goOnline(a);
  await connect('A', 'X');
  await company.say('A', 'after the frames that the backup did not have');
  expectSame(company, 'AXY');
});

test('a director who lost the device waits for the other directors and for no observer', async () => {
  const company = await openCompany('waits-for-no-observer', 'ABC', 'X');
  company.goOffline('X');
  await closeInfraDb(company.goOffline('C').env);
  await company.ask(await company.join('C', 1, [], 4));
  expectSame(company, 'ABC');
});

test('a removed observer gets no later frame and no state', async () => {
  const company = await openCompany('removed', 'A', 'X');
  const [a, x] = [company.nodeOf('A'), company.nodeOf('X')];
  const { height } = x.replica.state;
  await setObservers(company, 'A', '');
  await company.say('A', 'not for the observer');
  // Each device hears that the other one is there. The observer asks, and nobody answers.
  await company.deliver([['A', 'X'], ['X', 'A']].map(([at, other]) =>
    boardSyncInput(entityId, company.seat(at!), company.seat(other!)) as EntityOutput));
  expect(a.replica.state.observers).toBeUndefined();
  expect(a.replica.state.height).toBe(height + 2);
  expect(x.replica.state.height).toBe(height);
});

test('an observer who gets every message of the directors answers none of them', async () => {
  const company = await openCompany('signs-nothing', 'ABC', 'X');
  const x = company.goOffline('X');
  const kinds = new Set<string>();
  const answers: EntityOutput[] = [];
  const receive = async (messages: readonly EntityOutput[]): Promise<void> => {
    for (const message of messages) {
      const kind = message.bftMessage?.kind;
      // Questions about the last frame are for everybody who holds the state.
      if (kind === 'sync' || kind === 'synced') continue;
      for (const key of kind ? [kind] : Object.keys(message)) kinds.add(key);
      const input = { ...structuredClone(message), signerId: company.seat('X') } as EntityInput;
      const result = await applyEntityInput(x.env, x.replica, input, { fullStateCodec });
      x.replica = result.workingReplica;
      answers.push(...result.outputs);
    }
  };
  await receive(await company.say('A', 'both phases of one frame'));

  // The same directors in another order are a new board. Its seats vote on the chain first.
  const next = company.board(2n, seatsOf('BAC'));
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  answers.push(...await company.observe(x, [activation]));
  for (const label of 'ABC') await company.observe(company.nodeOf(label), [activation]);
  for (const label of 'ABC') await receive((await company.ask(company.nodeOf(label))).allOutputs);
  expect(x.replica.state.config).toEqual(next);

  // The leader is away, so another director gives up on it.
  company.goOffline('B');
  await receive(await company.say('A', 'waits for the leader'));
  const a = company.nodeOf('A');
  a.env.state.timestamp += getEntityLeaderTimeoutMs(1);
  a.env.state.eReplicas.set(`${entityId}:${company.seat('A')}`, a.replica);
  refreshScheduledWakeIndex(a.env);
  const [timeout] = createDueScheduledWakeInputs(a.env, a.env.state.timestamp);
  await receive((await applyEntityInput(a.env, a.replica, timeout!)).outputs);

  for (const kind of ['entityTxs', 'proposedFrame', 'vote', 'qc', 'hashPrecommits', 'jPrefixAttestations', 'leaderTimeoutVote']) {
    expect([...kinds]).toContain(kind);
  }
  expect(answers).toEqual([]);

  // Nor does his own wallet make him act.
  company.goOnline(x);
  await company.ask(x);
  await company.askForMinute(x);
  expect(x.replica.memberSync).toBeUndefined();
  const own = await applyEntityInput(x.env, x.replica, {
    entityId, signerId: company.seat('X'), entityTxs: [company.chat('X', 'my own command')],
  });
  expect(own.outcome).toMatchObject({ kind: 'rejected', code: 'ENTITY_SIGNER_NOT_ON_BOARD' });
  expect(sendFromWallet(company, 'X')).toThrow('ENTITY_SIGNER_NOT_ON_BOARD');
  refreshScheduledWakeIndex(x.env);
  expect(createDueScheduledWakeInputs(x.env, x.env.state.timestamp + DAY)).toEqual([]);
});

test('a board with an observer in the place of a lost phone starts at once', async () => {
  const company = await openCompany('lost-phone', 'ABC', 'X');
  const next = company.board(2n, seatsOf('ABX'));
  const { height } = company.nodeOf('X').replica.state;
  const lost = company.goOffline('C');
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  for (const label of 'ABX') await company.observe(company.nodeOf(label), [activation]);
  // One question of each device, and no clock moves.
  for (const label of 'ABX') await company.ask(company.nodeOf(label));
  expectSame(company, 'ABX');
  expect(company.nodeOf('X').replica.state).toMatchObject({ height: height + 1, config: next });

  // The phone is found again. It is no longer a phone of the board, and the one of the observer is.
  company.goOnline(lost);
  await company.observe(lost, [activation]);
  expect(sendFromWallet(company, 'C')).toThrow('ENTITY_SIGNER_NOT_ON_BOARD');
  expect(sendFromWallet(company, 'X')).not.toThrow();
});

test.each([
  ['one observer', 'X'],
  ['two observers who confirm each other', 'XY'],
])('%s, elected while the old board is away, signs nothing before the last frame of that board', async (name, observers) => {
  const company = await openCompany(`old-board-away:${name}`, 'ABC', observers);
  const elected = [...observers].map(company.goOffline);
  const { height } = elected[0]!.replica.state;
  await signOn(company);
  const board = [...'ABC'].map(company.goOffline);

  // The new board could sign without anybody else, and nobody there knows a frame above its own.
  const next = company.board(BigInt(observers.length), seatsOf(observers));
  const activation = company.activate(company.firstBoard, next, { height: 5 });
  elected.forEach(company.goOnline);
  for (const node of elected) await company.observe(node, [activation]);
  for (let minute = 0; minute < 10; minute++) await company.askAll();
  expectHeld(elected, height);

  board.forEach(company.goOnline);
  for (const node of board) await company.observe(node, [activation]);
  await company.askAll();
  expect(board[0]!.replica.state.height).toBe(height + 2);
  for (const node of elected) expectNextFrame(node, board[0]!);
});

test('an elected observer goes on alone one day after the only old device was destroyed, and not before', async () => {
  const company = await openCompany('destroyed', 'A', 'X');
  const last = company.goOffline('A');
  const x = company.nodeOf('X');
  x.env.state.timestamp = activatedAt;
  await company.observe(x, [company.activate(company.firstBoard, company.board(1n, { X: 1n }), { height: 5 })]);
  x.env.state.timestamp = activatedAt + DAY - 61_000;
  await company.askAll();
  expectHeld([x], last.replica.state.height);

  // The silence of the last day proves nothing: the device asks six questions after it.
  x.env.state.timestamp = activatedAt + DAY;
  await company.askForMinute(x);
  expectHeld([x], last.replica.state.height);
  await company.askForMinute(x);
  expectNextFrame(x, last);
});

test('an observer who comes back two days after his election takes the last frame of the old board first', async () => {
  const company = await openCompany('two-days-later', 'ABC', 'X');
  const x = company.goOffline('X');
  const { height } = x.replica.state;
  await signOn(company);
  const activation = company.activate(company.firstBoard, company.board(1n, { X: 1n }), { height: 5 });
  for (const label of 'ABC') {
    const node = company.nodeOf(label);
    node.env.state.timestamp = activatedAt + 2 * DAY;
    await company.observe(node, [activation]);
  }
  company.goOnline(x);
  await company.deliver(await company.observe(x, [activation]));
  expectHeld([x], height);
  await company.ask(x);
  expectNextFrame(x, company.nodeOf('A'));
});

test('a board that never signed cannot speak for the board before it', async () => {
  const company = await openCompany('two-in-a-row', 'ABC', 'X');
  const x = company.goOffline('X');
  const { height } = x.replica.state;
  await signOn(company);
  const board = [...'ABC'].map(company.goOffline);

  // The observer was the whole board between, and either seat of the last one could sign alone.
  const [between, last] = [company.board(1n, { X: 1n }), company.board(1n, seatsOf('XY'))];
  const events = [
    company.activate(company.firstBoard, between, { height: 5 }),
    company.activate(between, last, { height: 6, boardEpoch: 2 }),
  ];
  company.goOnline(x);
  await company.observe(x, events);
  const y = await company.join('Y', 1, events);
  for (let minute = 0; minute < 10; minute++) await company.askAll();
  expectHeld([x, y], height);

  board.forEach(company.goOnline);
  for (const node of board) await company.observe(node, events);
  await company.askAll();
  for (const node of [x, y]) expectNextFrame(node, board[0]!);
  expect(x.replica.state.config).toEqual(last);
});

test('a seat that may still finish a frame of the old board does not release the new one', async () => {
  const company = await openCompany('open-vote', 'ABC', 'X');
  const x = company.nodeOf('X');
  const { height } = x.replica.state;
  const locked = () => [...'ABC'].find(label => company.nodeOf(label).replica.lockedQC);
  await company.deliver(await company.command('A', company.chat('A', 'nobody finishes this frame')), {
    stopOnOutput: () => locked() !== undefined,
  });
  const voter = locked()!;
  const [ready, slow] = [...'ABC'].filter(label => label !== voter);
  const activation = company.activate(company.firstBoard, company.board(1n, { X: 1n }), { height: 5 });
  for (const label of ['X', voter, ready!]) await company.observe(company.nodeOf(label), [activation]);
  // One seat voted to commit the frame, and the network of another one still shows the old board: together they finish it.
  await company.askAll();
  expectHeld([x], height);

  await company.observe(company.nodeOf(slow!), [activation]);
  await company.askAll();
  expectNextFrame(x, company.nodeOf(slow!));
});
