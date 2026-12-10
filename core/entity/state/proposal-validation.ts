import { LIMITS } from '../../config/constants';
import {
  FinancialDataCorruptionError,
  validateMapInstance,
  validateObject,
} from '../../protocol/boundary/validation-primitives';

const PROPOSAL_ID_RE = /^prop_[0-9a-f]{64}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const VALID_VOTE_CHOICES = new Set<string>(['yes', 'no', 'abstain']);

const isValidVoteRecord = (rawVote: unknown): boolean => {
  if (typeof rawVote === 'string') {
    return VALID_VOTE_CHOICES.has(rawVote);
  }
  if (typeof rawVote !== 'object' || rawVote === null) return false;
  const proto = Object.getPrototypeOf(rawVote);
  if (proto !== Object.prototype && proto !== null) return false;
  const voteObj = rawVote as Record<string, unknown>;
  if (Object.getOwnPropertySymbols(voteObj).length > 0) return false;
  if (!Object.hasOwn(voteObj, 'choice') || typeof voteObj['choice'] !== 'string') return false;
  if (!VALID_VOTE_CHOICES.has(voteObj['choice'])) return false;
  if (!Object.hasOwn(voteObj, 'comment') || typeof voteObj['comment'] !== 'string') return false;
  return Object.keys(voteObj).every((key) => key === 'choice' || key === 'comment');
};

export const validateEntityProposals = (
  value: unknown,
  context: string,
): void => {
  const safeContext = typeof context === 'string' && context.length > 0 ? context : 'EntityState';
  const proposals = validateMapInstance(value, `${safeContext}.proposals`);
  if (proposals.size > LIMITS.MAX_PENDING_PROPOSALS_PER_ENTITY) {
    throw new FinancialDataCorruptionError(
      `${safeContext}.proposals exceeds ${LIMITS.MAX_PENDING_PROPOSALS_PER_ENTITY} bounded entries`,
    );
  }
  const pendingByProposer = new Set<string>();
  for (const [rawId, rawProposal] of proposals) {
    const id = typeof rawId === 'string' ? rawId : '';
    const item = `${safeContext}.proposals[${id || 'invalid'}]`;
    const proposal = validateObject(rawProposal, item);
    const hasOwnRequired =
      Object.hasOwn(proposal, 'id') &&
      Object.hasOwn(proposal, 'proposer') &&
      Object.hasOwn(proposal, 'boardHash') &&
      Object.hasOwn(proposal, 'boardEpoch') &&
      Object.hasOwn(proposal, 'actionHash') &&
      Object.hasOwn(proposal, 'votes') &&
      Object.hasOwn(proposal, 'created');
    const rawProposer = hasOwnRequired ? proposal['proposer'] : undefined;
    const proposer =
      typeof rawProposer === 'string' && rawProposer.trim() === rawProposer
        ? rawProposer.toLowerCase()
        : '';
    const boardHash = hasOwnRequired ? proposal['boardHash'] : undefined;
    const actionHash = hasOwnRequired ? proposal['actionHash'] : undefined;
    const boardEpoch = hasOwnRequired ? proposal['boardEpoch'] : undefined;
    const created = hasOwnRequired ? proposal['created'] : undefined;
    const votes = hasOwnRequired ? proposal['votes'] : undefined;

    if (
      !hasOwnRequired ||
      !PROPOSAL_ID_RE.test(id) ||
      proposal['id'] !== id ||
      !proposer ||
      typeof boardHash !== 'string' ||
      !BYTES32_RE.test(boardHash) ||
      typeof boardEpoch !== 'number' ||
      !Number.isSafeInteger(boardEpoch) ||
      boardEpoch < 0 ||
      typeof actionHash !== 'string' ||
      !BYTES32_RE.test(actionHash) ||
      !(votes instanceof Map) ||
      votes.size > LIMITS.MAX_VALIDATORS ||
      typeof created !== 'number' ||
      !Number.isSafeInteger(created) ||
      created < 0 ||
      'status' in proposal
    ) {
      throw new FinancialDataCorruptionError(`${item} invalid`);
    }

    const seenVoters = new Set<string>();
    for (const [rawVoter, rawVote] of votes) {
      if (
        typeof rawVoter !== 'string' ||
        rawVoter.length === 0 ||
        rawVoter.trim() !== rawVoter
      ) {
        throw new FinancialDataCorruptionError(`${item}.votes voter invalid`);
      }
      const normalizedVoter = rawVoter.toLowerCase();
      if (seenVoters.has(normalizedVoter)) {
        throw new FinancialDataCorruptionError(`${item}.votes duplicate voter`);
      }
      seenVoters.add(normalizedVoter);
      if (!isValidVoteRecord(rawVote)) {
        throw new FinancialDataCorruptionError(`${item}.votes entry invalid`);
      }
    }

    if (pendingByProposer.has(proposer)) {
      throw new FinancialDataCorruptionError(
        `${safeContext}.proposals has multiple pending entries for ${proposer}`,
      );
    }
    pendingByProposer.add(proposer);
  }
};
