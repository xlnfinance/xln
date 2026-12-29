import { expect } from 'bun:test';
import { hexlify } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey, signAccountFrame } from '../../../../account/crypto';
import { LIMITS } from '../../../../config/constants';
import { deriveEntityEncryptionPublicKey } from '../../../../entity/auth/crypto';
import { buildEntityTransactionProposalAction } from '../../../../entity/auth/authorization';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import { ENTITY_FRAME_WIRE_EVENT_SLACK_BYTES, measureEntityFrameWireBytes } from '../../../../entity/consensus/frame';
import { generateLazyEntityId } from '../../../../entity/factory';
import type { Profile } from '../../../../entity/profile';
import { computeProfileHash, signProfileRuntimeRoute } from '../../../../entity/profile/profile-signing';
import { generateProposalIdentity } from '../../../../entity/tx/processing/proposals';
import type { EntityFrame, EntityReplica } from '../../../../entity/types';
import { buildQuorumHanko } from '../../../../hanko/signing';
import { createEmptyEnv } from '../../../../runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { FailedEntityProposal } from '../../../../types/entity/infra-context';
import { makeAccount, makeJurisdiction } from '../../../helpers/cross-j';
import { emptyEntityAccountMap } from '../../../helpers/entity-account-map';
import { createEntityProposalFixture } from '../../../helpers/entity-proposal-fixture';
import { createTestJReplica } from '../../../helpers/j-replica';

type Payment = Extract<EntityTx, { type: 'htlcPayment' }>;
export type Seat = { env: RuntimeReplica; replica: EntityReplica; signerId: string };

/** The leader of a 2-of-3 board has the genuine Profiles of both sides of one Account. */
export const payingBoard = async (seed: string) => {
  const board = createEntityProposalFixture(seed, 2n);
  const jurisdiction = makeJurisdiction('approved-payment', 31337, '33', '44');
  const domain = { chainId: jurisdiction.chainId!, depositoryAddress: jurisdiction.depositoryAddress! };
  /** A fresh validator starts with its key and jurisdiction. */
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
  const seats: [Seat, Seat, Seat] = [start('1'), start('2'), start('3')];
  for (const { replica } of seats) {
    replica.state.config.jurisdiction = jurisdiction;
    replica.state.accounts = emptyEntityAccountMap(board.entityId)
      .updated(target, makeAccount(board.entityId, target, domain));
  }
  const certify = async (id: string, signers: string[], threshold: bigint, peer: string): Promise<Profile> => {
    const profile: Profile = {
      entityId: id,
      entityEncryptionPublicKey: id === board.entityId
        ? seats[0].replica.state.entityEncryptionPublicKey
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
  const leader = seats[0];
  for (const profile of profiles.values()) leader.env.gossip.restoreProfile(profile);
  leader.env.infrastructure!.observeOnlineEntityIds = ids => new Set(ids.filter(id => profiles.has(id)));
  const payment = (amount: bigint, route = [board.entityId, target]): Payment => ({
    type: 'htlcPayment',
    data: { targetEntityId: target, tokenId: 1, amount, maxSenderDebit: 1_000n, route, deliveryMode: 'instant' },
  });
  return { board, start, leader, seats, target, profiles, payment };
};

export type PayingBoard = Awaited<ReturnType<typeof payingBoard>>;

export const command = (seat: Seat, tx: EntityTx): EntityTx =>
  signedEntityCommandTx(buildSignedEntityCommand(seat.env, seat.replica.state, seat.signerId, [tx]));
export const vote = (seat: Seat, proposalId: string): EntityTx =>
  command(seat, { type: 'vote', data: { proposalId, voter: seat.signerId, choice: 'yes' } });

export const propose = (seat: Seat, txs: EntityTx[]) => {
  const action = buildEntityTransactionProposalAction(txs);
  return {
    id: generateProposalIdentity(seat.env, action, seat.signerId, seat.replica.state).proposalId,
    action,
    command: command(seat, { type: 'propose', data: { proposer: seat.signerId, action } }),
  };
};

/** The draft of `author` is committed on every seat and waits for one more vote. */
export const commitDraft = ({ board, seats }: PayingBoard, author: Seat, txs: EntityTx[]): string => {
  const { id, action } = propose(author, txs);
  for (const { replica } of seats) {
    replica.state.proposals.set(id, {
      id, proposer: author.signerId, action, boardHash: board.entityId, boardEpoch: 0, actionHash: `0x${'00'.repeat(32)}`,
      votes: new Map([[author.signerId, 'yes']]), created: 0,
    });
  }
  return id;
};

/** A new leader process can only use the context saved for this proposal. */
export const replayEnv = ({ start }: PayingBoard, context: EntityFrame['entityContext']): RuntimeReplica => {
  const { env, replica, signerId } = start('1');
  const key = `${replica.entityId}:${signerId}:${context.height}`;
  env.infrastructure!.replayEntityContexts = new Map([[key, structuredClone(context)]]);
  return env;
};

/** One journal can cover several attempts at the same Entity height. */
export const beginAttempts = ({ leader }: PayingBoard, env: RuntimeReplica, journaled: FailedEntityProposal[]) => {
  const failed = { journaled, recorded: [] as FailedEntityProposal[] };
  env.infrastructure!.failedEntityProposals = failed;
  const apply = (entityTxs: EntityTx[]) => applyEntityInput(env, leader.replica, {
    entityId: leader.replica.entityId, signerId: leader.signerId, entityTxs,
  });
  return { failed, apply };
};

export const lead = async (
  paying: PayingBoard,
  entityTxs: EntityTx[],
  env = paying.leader.env,
  journaled: FailedEntityProposal[] = [],
) => {
  const { apply, failed } = beginAttempts(paying, env, journaled);
  const result = await apply(entityTxs);
  return { frame: result.workingReplica.proposal, candidate: result.workingReplica.candidate, failed };
};

export const expectSameFrameAfterRestart = async (
  paying: PayingBoard,
  entityTxs: EntityTx[],
  live: Awaited<ReturnType<typeof lead>>,
) => {
  const env = replayEnv(paying, live.frame!.entityContext);
  const replayed = await lead(paying, structuredClone(entityTxs), env, structuredClone(live.failed.recorded));
  expect(replayed.failed.recorded).toEqual(live.failed.recorded);
  expect(replayed.frame?.txs).toEqual(live.frame!.txs);
  expect(replayed.frame?.hash).toBe(live.frame!.hash);
  expect(replayed.failed.journaled).toEqual([]);
};

export const proposalBytes = (
  { board }: PayingBoard,
  { txs, entityContext }: Pick<EntityFrame, 'txs' | 'entityContext'>,
): number => measureEntityFrameWireBytes({
  prevFrameHash: 'genesis', height: 1, timestamp: 1_000, events: [], entityId: board.entityId,
  stateRoot: '0x' + '00'.repeat(32), authorityRoot: '0x' + '00'.repeat(32),
  entityContext, txs,
});

/** Runs with a frame limit that `bytes` of transactions and context fill exactly. */
export const withWireBudget = async (bytes: number, run: () => Promise<void>): Promise<void> => {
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
