/**
 * A payment that a board approved, from the votes to the frame: which payments the leader prepares, what happens when
 * one of them cannot be prepared, and that replay takes the same frame out of the same queue.
 */
import { expect, test } from 'bun:test';
import { hexlify } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../../account/crypto';
import { getEffectiveHtlcFrameTxs } from '../../../../books/pay/materialize-context';
import { LIMITS } from '../../../../config/constants';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { buildEntityTransactionProposalAction } from '../../../../entity/auth/authorization';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import { ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES, measureEntityFrameWireBytes } from '../../../../entity/consensus/frame';
import { fitEntityProposalToWireBudget } from '../../../../entity/consensus/proposal/wire-budget';
import { generateLazyEntityId } from '../../../../entity/factory';
import type { Profile } from '../../../../entity/profile';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../../entity/profile/profile-signing';
import { generateProposalIdentity } from '../../../../entity/tx/processing/proposals';
import type { EntityReplica } from '../../../../entity/types';
import { buildQuorumHanko } from '../../../../hanko/signing';
import { createEmptyEnv } from '../../../../runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import { makeAccount, makeJurisdiction } from '../../../helpers/cross-j';
import { emptyEntityAccountMap } from '../../../helpers/entity-account-map';
import { createTestJReplica } from '../../../helpers/j-replica';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';

type Payment = Extract<EntityTx, { type: 'htlcPayment' }>;
type Seat = { env: RuntimeReplica; replica: EntityReplica; signerId: string };

/** A 2-of-3 board with one Account; its leader sees genuine Profiles of both sides. */
const payingBoard = async (seed: string) => {
  const board = createEntityProposalFixture(seed, 2n);
  const jurisdiction = makeJurisdiction('approved-payment', 31337, '33', '44');
  const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };
  /** A validator as its Runtime starts: its key and the imported jurisdiction, nothing else. */
  const start = (label: string): Seat => {
    const seat = board.createValidator(label);
    seat.env.state.jReplicas.set(jurisdiction.name, createTestJReplica({
      name: jurisdiction.name, chainId: domain.chainId, blockTimeMs: 1_000,
      contracts: {
        depository: domain.depositoryAddress, entityRegistry: jurisdiction.entityRegistryAddress,
        account: '0x000000000000000000000000000000000000ac01', clauseEvaluator: '0x000000000000000000000000000000000000de17',
      },
    }));
    return seat;
  };
  const keys = createEmptyEnv(`${seed}:profiles`);
  const key = (label: string) => deriveSignerKeySync(seed, label);
  const register = (label: string): string => {
    const signerId = deriveSignerAddressSync(seed, label).toLowerCase();
    registerSignerKey(keys, signerId, key(label));
    return signerId;
  };
  const boardSigners = ['1', '2', '3'].map(register);
  const targetSigner = register('target');
  const target = generateLazyEntityId([targetSigner], 1n).toLowerCase();
  const seats: Seat[] = ['1', '2', '3'].map(start);
  for (const { replica } of seats) {
    replica.state.config.jurisdiction = jurisdiction;
    replica.state.accounts = emptyEntityAccountMap(board.entityId)
      .updated(target, makeAccount(board.entityId, target, domain));
  }
  const certify = async (id: string, signers: string[], threshold: bigint, peer: string): Promise<Profile> => {
    const profile: Profile = {
      entityId: id,
      entityEncryptionPublicKey: id === board.entityId
        ? seats[0]!.replica.state.entityEncryptionPublicKey
        : deriveEntityEncryptionPublicKey(hexlify(key('target')), id),
      name: 'member', avatar: '', bio: '', website: '', lastUpdated: 1,
      runtimeId: signers[0]!, runtimeEncPubKey: `0x${'12'.repeat(32)}`,
      publicAccounts: [peer], wsUrl: null, relays: [],
      metadata: { isHub: true, routingFeePPM: 0, baseFee: 0n, jurisdiction: { name: jurisdiction.name, ...domain } },
      accounts: [{ counterpartyId: peer, domain, tokenCapacities: { 1: { inCapacity: 1000n, outCapacity: 1000n } } }],
    };
    const digest = computeProfileHash(profile);
    profile.metadata.profileHanko = await buildQuorumHanko(keys, id, digest,
      signers.slice(0, Number(threshold)).map(signerId => ({ signerId, signature: signAccountFrame(keys, signerId, digest) })),
      { threshold, validators: signers, shares: Object.fromEntries(signers.map(s => [s, 1n])) });
    return signProfileRuntimeRoute(keys, profile, signers[0]!);
  };
  const profiles = new Map([
    [board.entityId, await certify(board.entityId, boardSigners, 2n, target)],
    [target, await certify(target, [targetSigner], 1n, board.entityId)],
  ]);
  const leader = seats[0]!;
  for (const profile of profiles.values()) leader.env.gossip.restoreProfile(profile);
  leader.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids.filter(id => profiles.has(id)));
  const payment = (amount: bigint, route = [board.entityId, target]): Payment => ({
    type: 'htlcPayment',
    data: { targetEntityId: target, tokenId: 1, amount, maxSenderDebit: 1_000n, route, deliveryMode: 'instant' },
  });
  return { board, start, leader, seats, target, profiles, payment };
};

type PayingBoard = Awaited<ReturnType<typeof payingBoard>>;

const command = (seat: Seat, tx: EntityTx): EntityTx =>
  signedEntityCommandTx(buildSignedEntityCommand(seat.env, seat.replica.state, seat.signerId, [tx]));
const vote = (seat: Seat, proposalId: string): EntityTx =>
  command(seat, { type: 'vote', data: { proposalId, voter: seat.signerId, choice: 'yes' } });

const propose = (seat: Seat, txs: EntityTx[]) => {
  const action = buildEntityTransactionProposalAction(txs);
  return {
    id: generateProposalIdentity(seat.env, action, seat.signerId, seat.replica.state).proposalId,
    action,
    command: command(seat, { type: 'propose', data: { proposer: seat.signerId, action } }),
  };
};

/** The draft of `author` is committed on every seat and waits for one more vote. */
const commitDraft = ({ board, seats }: PayingBoard, author: Seat, txs: EntityTx[]): string => {
  const { id, action } = propose(author, txs);
  for (const { replica } of seats) {
    replica.state.proposals.set(id, {
      id, proposer: author.signerId, action, boardHash: board.entityId, boardEpoch: 0, actionHash: `0x${'00'.repeat(32)}`,
      votes: new Map([[author.signerId, 'yes']]), created: 0,
    });
  }
  return id;
};

const lead = async ({ leader }: PayingBoard, entityTxs: EntityTx[], env = leader.env) => {
  const failed = { journaled: env.infrastructure!.failedEntityProposals?.journaled ?? [], recorded: [] as never[] };
  env.infrastructure!.failedEntityProposals = failed;
  const result = await applyEntityInput(env, leader.replica, {
    entityId: leader.replica.entityId, signerId: leader.signerId, entityTxs,
  });
  return { result, frame: result.workingReplica.proposal, candidate: result.workingReplica.candidate, failed };
};

/** The leader starts again: no gossip, only the journal. It must propose the same frame. */
const expectSameFrameAfterRestart = async (paying: PayingBoard, entityTxs: EntityTx[], live: Awaited<ReturnType<typeof lead>>) => {
  const { env, signerId, replica } = paying.start('1');
  env.infrastructure!.replayEntityContexts = new Map([[
    `${replica.entityId}:${signerId}:${live.frame!.height}`, live.frame!.entityContext,
  ]]);
  env.infrastructure!.failedEntityProposals = { journaled: structuredClone(live.failed.recorded), recorded: [] };
  const replayed = await lead(paying, structuredClone(entityTxs), env);
  expect(replayed.failed.recorded).toEqual(live.failed.recorded);
  expect(replayed.frame?.txs).toEqual(live.frame!.txs);
  expect(replayed.frame?.hash).toBe(live.frame!.hash);
  expect(env.infrastructure!.failedEntityProposals.journaled).toEqual([]);
};

const expectAccepted = async (seat: Seat, frame: NonNullable<EntityReplica['proposal']>) => {
  const judged = await applyEntityInput(seat.env, seat.replica, {
    entityId: seat.replica.entityId, signerId: seat.signerId, proposedFrame: structuredClone(frame),
  });
  expect(judged.outcome.kind).not.toBe('rejected');
  expect(judged.workingReplica.lockedFrame?.hash ?? judged.workingReplica.proposal?.hash
    ?? judged.workingReplica.candidate?.frameHash).toBe(frame.hash);
};

test('a payment that is asked for and approved in one frame is prepared and leaves', async () => {
  const paying = await payingBoard('propose-and-vote');
  const [leader, second] = paying.seats as [Seat, Seat];
  const payment = paying.payment(10n);
  const asked = propose(leader, [payment]);
  const entityTxs = [asked.command, vote(second, asked.id)];
  expect(getEffectiveHtlcFrameTxs(leader.replica.state, entityTxs)).toEqual([payment]);
  // An unknown proposal stays unknown.
  expect(getEffectiveHtlcFrameTxs(leader.replica.state, [vote(second, asked.id)])).toEqual([]);

  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toHaveLength(2);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(1);
  expect(live.candidate?.state.proposals.size).toBe(0);
  expect(live.candidate?.state.paybook.entries.size).toBe(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test.each(['no route', 'a forged Profile'] as const)('the deciding vote stands when its payment has %s', async trouble => {
  const paying = await payingBoard(`refused-draft-${trouble}`);
  const [leader, second] = paying.seats as [Seat, Seat];
  const good = paying.payment(10n);
  const bad = trouble === 'no route'
    ? paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target])
    : paying.payment(11n);
  if (trouble === 'a forged Profile') {
    const genuine = paying.profiles.get(paying.target)!;
    leader.env.gossip.restoreProfile({ ...genuine, name: 'somebody else', lastUpdated: genuine.lastUpdated + 1 });
  }
  const id = commitDraft(paying, second, trouble === 'no route' ? [good, bad] : [bad]);
  const entityTxs = [vote(leader, id)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  // The draft is closed whole: its good payment left nothing behind.
  expect(live.frame?.entityContext.htlc.originated).toEqual([]);
  expect(live.candidate?.state.proposals.get(id)?.refused).toStartWith('HTLC_PAYMENT_PREPARED_CONTEXT_REQUIRED');
  expect(live.candidate?.state.paybook.entries.size).toBe(0);
  expect(live.failed.recorded).toHaveLength(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test('a draft that cannot be prepared does not take the payment of another draft along', async () => {
  const paying = await payingBoard('refused-beside-good');
  const [leader, second, third] = paying.seats as [Seat, Seat, Seat];
  const badId = commitDraft(paying, second, [paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target])]);
  const goodId = commitDraft(paying, third, [paying.payment(10n)]);
  const entityTxs = [vote(leader, badId), vote(second, goodId)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  expect(live.frame?.entityContext.htlc.originated).toHaveLength(1);
  expect(live.failed.recorded).toMatchObject([{ txCount: 2, rejectedIndex: 0 }]);
  expect(live.candidate?.state.proposals.get(badId)?.refused).toBeDefined();
  expect(live.candidate?.state.proposals.has(goodId)).toBe(false);
  expect(live.candidate?.state.paybook.entries.size).toBe(1);
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

test('replay keeps the deciding vote of a refused draft after an unrelated command', async () => {
  const paying = await payingBoard('refused-after-chat');
  const [leader, second] = paying.seats as [Seat, Seat];
  const bad = paying.payment(11n, [paying.board.entityId, `0x${'77'.repeat(32)}`, paying.target]);
  const id = commitDraft(paying, second, [bad]);
  const chat = command(second, { type: 'chat', data: { from: second.signerId, message: 'before the vote' } });
  const entityTxs = [chat, vote(leader, id)];
  const live = await lead(paying, entityTxs);
  expect(live.frame?.txs).toEqual(entityTxs);
  expect(live.frame?.entityContext.htlc.originated).toEqual([]);
  expect(live.failed.recorded).toMatchObject([{ txCount: 2, rejectedIndex: 1 }]);
  expect(live.candidate?.state.proposals.get(id)?.refused).toBeDefined();
  await expectAccepted(second, live.frame!);
  await expectSameFrameAfterRestart(paying, entityTxs, live);
});

/** Live fit, then the fit of a restarted leader that has only the committed context. */
const fitTwice = async ({ leader, board, start }: PayingBoard, proposalTxs: EntityTx[]) => {
  const live = await fitEntityProposalToWireBudget({
    env: leader.env, replica: leader.replica, proposalTxs,
  });
  const restarted = start('1');
  restarted.env.infrastructure!.replayEntityContexts = new Map([[
    `${board.entityId}:${leader.signerId}:1`, live.entityContext,
  ]]);
  const replayed = await fitEntityProposalToWireBudget({
    env: restarted.env, replica: leader.replica, proposalTxs,
  });
  return { live, replayed };
};

/** Runs with a frame limit that `bytes` of transactions and context fill exactly. */
const withWireBudget = async (bytes: number, run: () => Promise<void>): Promise<void> => {
  const limits = LIMITS as { MAX_FRAME_SIZE_BYTES: number };
  const original = limits.MAX_FRAME_SIZE_BYTES;
  const slack = ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES;
  let limit = Math.floor((bytes + slack) / 0.9);
  while (limit - slack - Math.floor(limit / 10) < bytes) limit += 1;
  limits.MAX_FRAME_SIZE_BYTES = limit;
  try {
    await run();
  } finally {
    limits.MAX_FRAME_SIZE_BYTES = original;
  }
};

test('live and replay cut the frame at one place', async () => {
  const paying = await payingBoard('cut-in-one-place');
  const { leader } = paying;
  const wide = (index: number): EntityTx =>
    ({ type: 'chat', data: { from: leader.signerId, message: `${index}:${'x'.repeat(900)}` } });
  const first = paying.payment(10n);
  const last = paying.payment(11n);
  const filler = Array.from({ length: 30 }, (_, index) => wide(index));
  const proposalTxs = [first, ...filler, last];
  const fitted = await fitTwice(paying, proposalTxs);
  const bytes = measureEntityFrameWireBytes({
    prevFrameHash: 'genesis', height: 1, timestamp: 1_000, events: [], entityId: paying.board.entityId,
    stateRoot: `0x${'00'.repeat(32)}`, authorityRoot: `0x${'00'.repeat(32)}`,
    entityContext: fitted.live.entityContext, txs: fitted.live.txs,
  });
  // One byte short of everything: the frame must end earlier, and the context of the last payment is gone with it.
  await withWireBudget(bytes - 1, async () => {
    const { live, replayed } = await fitTwice(paying, proposalTxs);
    expect(live.entityContext.htlc.originated).toHaveLength(1);
    expect(replayed.txs).toEqual(live.txs);
    // The candidate is halved once. Replay must make that same cut even with the smaller saved context.
    expect(live.txs).toEqual(proposalTxs.slice(0, 16));
  });
});

test('replay leaves the second copy of a payment to the next frame', async () => {
  const paying = await payingBoard('second-copy');
  const { live } = await fitTwice(paying, [paying.payment(10n)]);
  const { board, start, leader } = paying;
  const restarted = start('1');
  restarted.env.infrastructure!.replayEntityContexts = new Map([[`${board.entityId}:${leader.signerId}:1`, live.entityContext]]);
  const proposalTxs = [paying.payment(10n), paying.payment(10n)];
  const replayed = await fitEntityProposalToWireBudget({
    env: restarted.env, replica: leader.replica, proposalTxs,
  });
  expect(replayed.txs).toEqual([proposalTxs[0]!]);
});
