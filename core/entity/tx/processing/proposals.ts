import type { ConsensusConfig, EntityState, Proposal, ProposalAction } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import { createHash } from '../../../support/platform-crypto';
import { safeStringify } from '../../../protocol/serialization';
import { createStructuredLogger, shortHash } from '../../../support/logger';
import {
  canonicalEntityBoardSignerId,
  hashEntityProposalAction,
  resolveCanonicalEntityBoardShares,
} from '../../auth/authorization';
import { addMessage } from '../../frame-events';
import { nextEntityCommandNonce, resolveEntityCommandBoard } from '../../command';
import { LIMITS } from '../../../config/constants';
import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';

const proposalLog = createStructuredLogger('entity.basic');

export type ProposalVote = Proposal['votes'] extends Map<string, infer Vote> ? Vote : never;

/**
 * What the votes of one proposal decide. The reducer and every reader that looks ahead at a frame ask this one rule,
 * so a payment is prepared for exactly the vote that releases it.
 */
export const tallyProposalVotes = (
  votes: ReadonlyMap<string, ProposalVote>,
  config: ConsensusConfig,
): Readonly<{ outcome: 'approved' | 'voted_down' | 'open'; yes: bigint; no: bigint; abstain: bigint; blockingPower: bigint }> => {
  const shares = resolveCanonicalEntityBoardShares(config);
  const power = { yes: 0n, no: 0n, abstain: 0n };
  for (const [signerId, vote] of votes) {
    power[typeof vote === 'object' ? vote.choice : vote] += shares.bySigner.get(signerId) ?? 0n;
  }
  // Voted down as soon as the power that is left cannot reach the threshold any more.
  const blockingPower = shares.total - config.threshold + 1n;
  const outcome = power.yes >= config.threshold
    ? 'approved'
    : power.no + power.abstain >= blockingPower ? 'voted_down' : 'open';
  return { outcome, ...power, blockingPower };
};

/**
 * Timestamp is shared by every transaction in an Entity frame. It therefore
 * cannot distinguish two intentional same-action commands in that frame.
 * The signed per-board-epoch command nonce is already the exact replay fence: an
 * exact retry is skipped before the proposal is made, while a new nonce is a new
 * governance intent even when its action bytes are identical.
 */
export const deriveProposalIdentity = (input: Readonly<{
  action: ProposalAction;
  proposer: string;
  boardHash: string;
  boardEpoch: number;
  commandNonce: bigint;
}>): Readonly<{ proposalId: string; actionHash: string }> => {
  const actionHash = hashEntityProposalAction(input.action);
  const proposalData = safeStringify({
    actionHash,
    proposer: canonicalEntityBoardSignerId(input.proposer),
    boardHash: input.boardHash,
    boardEpoch: input.boardEpoch,
    commandNonce: input.commandNonce,
  });
  const hash = createHash('sha256').update(proposalData).digest('hex');
  return { proposalId: `prop_${hash}`, actionHash };
};

export const generateProposalIdentity = (
  env: EntityRuntimeContext,
  action: ProposalAction,
  proposer: string,
  entityState: EntityState,
): Readonly<{ proposalId: string; actionHash: string }> => {
  const { boardHash, boardEpoch } = resolveEntityCommandBoard(env, entityState);
  const commandNonce = nextEntityCommandNonce(
    entityState, boardHash, boardEpoch, canonicalEntityBoardSignerId(proposer),
  );
  return deriveProposalIdentity({ action, proposer, boardHash, boardEpoch, commandNonce });
};

export const generateProposalId = (
  env: EntityRuntimeContext,
  action: ProposalAction,
  proposer: string,
  entityState: EntityState,
): string => generateProposalIdentity(env, action, proposer, entityState).proposalId;

const MAX_PENDING_ENTITY_PROPOSALS = LIMITS.MAX_PENDING_PROPOSALS_PER_ENTITY;

export const assertEntityProposalCapacity = (state: EntityState, rawProposer: string): void => {
  const proposer = canonicalEntityBoardSignerId(rawProposer);
  const existing = Array.from(state.proposals.values())
    .find(proposal => canonicalEntityBoardSignerId(proposal.proposer) === proposer);
  // The new draft takes the place of a closed one.
  if (existing?.refused !== undefined) return;
  if (state.proposals.size >= MAX_PENDING_ENTITY_PROPOSALS) {
    throw rejectFailure(
      'ENTITY_PROPOSAL_PENDING_LIMIT_EXCEEDED',
      `ENTITY_PROPOSAL_PENDING_LIMIT_EXCEEDED:${state.proposals.size}:${MAX_PENDING_ENTITY_PROPOSALS}`,
    );
  }
  if (existing) {
    throw rejectFailure(
      'ENTITY_PROPOSAL_PROPOSER_PENDING_LIMIT',
      `ENTITY_PROPOSAL_PROPOSER_PENDING_LIMIT:${proposer}:${existing.id}`,
    );
  }
};

/**
 * A board rotation is a new governance authority namespace. Pending work from
 * the old board is deleted: presence means live, while the certified Entity
 * signed frame in the bounded Runtime WAL is the terminal audit record. Retaining executed/rejected
 * proposal bodies in every future root would turn the live state into an unbounded
 * consensus state and duplicate the Runtime WAL.
 */
export const normalizeEntityProposalBoard = (env: EntityRuntimeContext, state: EntityState): EntityState => {
  if (state.proposals.size === 0) return state;
  const currentBoard = resolveEntityCommandBoard(env, state);
  let proposals: Map<string, Proposal> | undefined;
  for (const [id, proposal] of state.proposals) {
    const proposalBoardHash = String(proposal.boardHash ?? '').trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(proposalBoardHash)) {
      throw new Error(`ENTITY_PROPOSAL_BOARD_HASH_INVALID:${id}:${proposalBoardHash || 'missing'}`);
    }
    if (!Number.isSafeInteger(proposal.boardEpoch) || proposal.boardEpoch < 0) {
      throw new Error(`ENTITY_PROPOSAL_BOARD_EPOCH_INVALID:${id}:${String(proposal.boardEpoch)}`);
    }
    if (
      proposalBoardHash === currentBoard.boardHash &&
      proposal.boardEpoch === currentBoard.boardEpoch
    ) continue;
    proposals ??= new Map(state.proposals);
    proposals.delete(id);
  }
  return proposals ? { ...state, proposals } : state;
};

export const executeProposal = (entityState: EntityState, proposal: Proposal): EntityState => {
  if (proposal.action.type === 'collective_message') {
    const message = `[COLLECTIVE] ${proposal.action.data.message}`;
    proposalLog.debug('proposal.execute_collective_message', { proposal: shortHash(proposal.id) });

    const nextState = { ...entityState };
    addMessage(nextState, message);
    return nextState;
  }
  return entityState;
};
