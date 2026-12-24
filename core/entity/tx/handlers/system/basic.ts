import { rejectFailure } from "../../../../protocol/errors/failure-taxonomy";

import { createOrderbookExtState, spreadDistributionTotal, validateSpreadDistribution } from '../../../../books/swap';
import type { EntityCandidateEffect, EntityInput, EntityState, Proposal } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import {
  isProfileEntityKind,
  isProfileEntitySector,
  normalizeEntityName,
} from '../../../profile';
import { compareStableText } from '../../../../protocol/serialization';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { isValidEntityId } from '../../../../protocol/identity';
import { accountStateDomainFromJurisdiction, sameAccountStateDomain } from '../../../../account/commitment/state-root';
import { addMessage, addTextMessage } from '../../../frame-events';
import {
  assertEntityProposalCapacity,
  executeProposal,
  generateProposalIdentity,
} from '../../processing/proposals';
import { commandRefusedEvents } from '../../processing/command-refusal';
import {
  assertEntityProposalAction,
  resolveCanonicalEntityBoardShares,
} from '../../../auth/authorization';
import { resolveEntityCommandBoard } from '../../../command';
import { createStructuredLogger, shortHash, shortId } from '../../../../support/logger';
import { normalizeEntityRef } from '../../account-key';

const basicLog = createStructuredLogger('entity.basic');

type BasicEntityTxResult = {
  newState: EntityState;
  outputs: EntityInput[];
  approvedEntityTxs?: EntityTx[];
  approvedDraft?: Proposal;
  candidateEffects?: EntityCandidateEffect[];
};

type EntityTxOf<T extends EntityTx['type']> = Extract<EntityTx, { type: T }>;

export const handleChatEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'chat'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const { from, message } = entityTx.data;

  if (message.length === 0 || message.length > 1000) {
    basicLog.warn('chat.rejected', { from, length: message.length });
    return { newState: entityState, outputs: [] };
  }

  const newEntityState = prepareEntityTxState(entityState, mutableFrameState);
  addTextMessage(newEntityState, from, message);

  return { newState: newEntityState, outputs: [] };
};

export const handleChatMessageEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'chatMessage'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const { message } = entityTx.data;
  const newEntityState = prepareEntityTxState(entityState, mutableFrameState);

  addMessage(newEntityState, message);

  return { newState: newEntityState, outputs: [] };
};

export const handleProposeEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTxOf<'propose'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const proposer = entityTx.data.proposer.trim().toLowerCase();
  const shares = resolveCanonicalEntityBoardShares(entityState.config);
  const proposerPower = shares.bySigner.get(proposer);
  if (proposerPower === undefined) throw rejectFailure('ENTITY_PROPOSAL_PROPOSER_UNKNOWN', `ENTITY_PROPOSAL_PROPOSER_UNKNOWN:${proposer}`);
  const board = resolveEntityCommandBoard(env, entityState);
  const action = assertEntityProposalAction(entityTx.data.action);
  assertEntityProposalCapacity(entityState, proposer);
  const { proposalId, actionHash } = generateProposalIdentity(env, action, proposer, entityState);
  if (entityState.proposals.has(proposalId)) throw rejectFailure('ENTITY_PROPOSAL_DUPLICATE', `ENTITY_PROPOSAL_DUPLICATE:${proposalId}`);

  basicLog.debug('proposal.create', {
    proposal: shortHash(proposalId),
    proposer: shortId(proposer),
    action: action.type,
  });

  const proposal: Proposal = {
    id: proposalId,
    proposer,
    boardHash: board.boardHash,
    boardEpoch: board.boardEpoch,
    action,
    actionHash,
    votes: new Map<string, 'yes' | 'no' | 'abstain' | { choice: 'yes' | 'no' | 'abstain'; comment: string }>([
      [proposer, 'yes'],
    ]),
    created: entityState.timestamp,
  };

  const shouldExecuteImmediately = proposerPower >= entityState.config.threshold;
  let newEntityState = prepareEntityTxState(entityState, mutableFrameState);
  for (const [id, closed] of newEntityState.proposals) {
    if (closed.refused !== undefined && closed.proposer === proposer) newEntityState.proposals.delete(id);
  }

  if (shouldExecuteImmediately) {
    newEntityState = executeProposal(newEntityState, proposal);
    basicLog.debug('proposal.executed_immediately', {
      proposal: shortHash(proposalId),
      proposer: shortId(proposer),
      proposerPower: proposerPower.toString(),
      threshold: entityState.config.threshold.toString(),
    });
    // Presence is pending. The next certified frame records completion; keeping
    // a terminal proposal here would re-hash the same body forever.
  } else {
    basicLog.debug('proposal.pending_votes', {
      proposal: shortHash(proposalId),
      proposer: shortId(proposer),
      proposerPower: proposerPower.toString(),
      threshold: entityState.config.threshold.toString(),
    });
    newEntityState.proposals.set(proposalId, proposal);
  }

  return {
    newState: newEntityState,
    outputs: [],
    ...(shouldExecuteImmediately && action.type === 'entity_transaction'
      ? { approvedEntityTxs: structuredClone(action.data.txs) }
      : {}),
  };
};

export const handleVoteEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTxOf<'vote'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const { proposalId, choice, comment } = entityTx.data;
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 280)) {
    throw rejectFailure('ENTITY_PROPOSAL_COMMENT_TOO_LONG', `ENTITY_PROPOSAL_COMMENT_TOO_LONG:${String(comment).length}`);
  }
  const voter = entityTx.data.voter.trim().toLowerCase();
  const proposal = entityState.proposals.get(proposalId);

  if (!proposal) throw rejectFailure('ENTITY_PROPOSAL_VOTE_TARGET_MISSING', `ENTITY_PROPOSAL_VOTE_TARGET_MISSING:${proposalId}`);
  if (proposal.refused !== undefined) throw rejectFailure('ENTITY_PROPOSAL_CLOSED', `ENTITY_PROPOSAL_CLOSED:${proposalId}`);
  const shares = resolveCanonicalEntityBoardShares(entityState.config);
  if (!shares.bySigner.has(voter)) throw rejectFailure('ENTITY_PROPOSAL_VOTER_UNKNOWN', `ENTITY_PROPOSAL_VOTER_UNKNOWN:${voter}`);
  const board = resolveEntityCommandBoard(env, entityState);
  if (proposal.boardHash.toLowerCase() !== board.boardHash) {
    throw rejectFailure('ENTITY_PROPOSAL_BOARD_MISMATCH', `ENTITY_PROPOSAL_BOARD_MISMATCH:${proposalId}:${proposal.boardHash}:${board.boardHash}`);
  }
  if (proposal.boardEpoch !== board.boardEpoch) {
    throw rejectFailure('ENTITY_PROPOSAL_EPOCH_MISMATCH', `ENTITY_PROPOSAL_EPOCH_MISMATCH:${proposalId}:${proposal.boardEpoch}:${board.boardEpoch}`);
  }
  if (proposal.votes.has(voter)) throw rejectFailure('ENTITY_PROPOSAL_DUPLICATE_VOTE', `ENTITY_PROPOSAL_DUPLICATE_VOTE:${proposalId}:${voter}`);

  basicLog.debug('vote.received', { proposal: shortHash(proposalId), voter: shortId(voter), choice });

  const newEntityState = prepareEntityTxState(entityState, mutableFrameState);
  const updatedProposal = {
    ...proposal,
    votes: new Map(proposal.votes),
  };
  const voteData:
    | 'yes'
    | 'no'
    | 'abstain'
    | { choice: 'yes' | 'no' | 'abstain'; comment: string } =
    comment !== undefined ? { choice, comment } : choice;
  updatedProposal.votes.set(voter, voteData);

  const votePower = (choiceToCount: 'yes' | 'no' | 'abstain'): bigint =>
    Array.from(updatedProposal.votes.entries()).reduce((total, [signerId, rawVote]) => {
      const vote = typeof rawVote === 'object' ? rawVote.choice : rawVote;
      return vote === choiceToCount ? total + (shares.bySigner.get(signerId) ?? 0n) : total;
    }, 0n);
  const totalYesPower = votePower('yes');
  const totalNoPower = votePower('no');
  const totalAbstainPower = votePower('abstain');

  const totalShares = shares.total;
  const noPowerToBlockQuorum = totalShares - entityState.config.threshold + 1n;
  const percentage = ((Number(totalYesPower) / Number(entityState.config.threshold)) * 100).toFixed(1);
  basicLog.debug('vote.tally', {
    proposal: shortHash(proposalId),
    totalYesPower: totalYesPower.toString(),
    totalNoPower: totalNoPower.toString(),
    totalAbstainPower: totalAbstainPower.toString(),
    noPowerToBlockQuorum: noPowerToBlockQuorum.toString(),
    totalShares: totalShares.toString(),
    threshold: entityState.config.threshold.toString(),
    thresholdPercent: percentage,
  });

  if (totalYesPower >= entityState.config.threshold) {
    const executedState = executeProposal(newEntityState, updatedProposal);
    executedState.proposals.delete(proposalId);
    return {
      newState: executedState,
      outputs: [],
      ...(updatedProposal.action.type === 'entity_transaction'
        ? { approvedEntityTxs: structuredClone(updatedProposal.action.data.txs), approvedDraft: updatedProposal }
        : {}),
    };
  }

  // Reject as soon as the remaining possible yes power (total - no - abstain)
  // cannot reach the exact threshold configured by this board.
  if (totalNoPower + totalAbstainPower >= noPowerToBlockQuorum) {
    newEntityState.proposals.delete(proposalId);
    // State keeps no rejected request, so without this event the director who asked would only see it vanish.
    const asked: EntityTx = { type: 'propose', data: { proposer: proposal.proposer, action: proposal.action } };
    return {
      newState: newEntityState,
      outputs: [],
      candidateEffects: commandRefusedEvents(newEntityState.entityId, asked, 'ENTITY_PROPOSAL_VOTED_DOWN'),
    };
  }

  newEntityState.proposals.set(proposalId, updatedProposal);
  return { newState: newEntityState, outputs: [] };
};

export const handleProfileUpdateEntityTx = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  entityTx: EntityTxOf<'profile-update'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const profileData = entityTx.data.profile;
  if (!profileData || profileData.entityId !== entityState.entityId) {
    throw rejectFailure('PROFILE_UPDATE_INVALID_ENTITY', `PROFILE_UPDATE_INVALID_ENTITY: expected=${entityState.entityId} got=${String(profileData?.entityId || '')}`);
  }
  for (const field of ['name', 'avatar', 'bio', 'website'] as const) {
    const text: unknown = profileData[field];
    if (text !== undefined && typeof text !== 'string') {
      throw rejectFailure('PROFILE_UPDATE_TEXT_INVALID', `PROFILE_UPDATE_TEXT_INVALID:${field}`);
    }
  }
  const entityKind = profileData.entityKind === undefined
    ? entityState.profile.entityKind
    : profileData.entityKind === null
      ? undefined
      : profileData.entityKind;
  if (entityKind !== undefined && !isProfileEntityKind(entityKind)) {
    throw rejectFailure('PROFILE_UPDATE_ENTITY_KIND_INVALID', `PROFILE_UPDATE_ENTITY_KIND_INVALID:${String(entityKind)}`);
  }
  const sectors = profileData.sectors === undefined
    ? entityState.profile.sectors ?? []
    : profileData.sectors;
  if (!Array.isArray(sectors) || sectors.length > 4 || sectors.some(value => !isProfileEntitySector(value))) {
    throw new Error('PROFILE_UPDATE_ENTITY_SECTORS_INVALID');
  }
  const canonicalSectors = [...sectors].sort(compareStableText);
  if (new Set(sectors).size !== sectors.length || canonicalSectors.some((value, index) => value !== sectors[index])) {
    throw rejectFailure('PROFILE_UPDATE_ENTITY_SECTORS_NONCANONICAL');
  }
  const pin = entityTx.data.pinPublicAccount;
  if (pin !== undefined) {
    const account = isValidEntityId(pin) ? entityState.accounts.get(pin) : undefined;
    const jurisdiction = entityState.config.jurisdiction;
    if (
      !entityState.profile.isHub || !account || account.status !== 'active' ||
      !(account.currentHeight > 0) || !jurisdiction ||
      !sameAccountStateDomain(account.state.domain, accountStateDomainFromJurisdiction(jurisdiction))
    ) throw rejectFailure('PROFILE_PUBLIC_ACCOUNT_INVALID');
  }
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  if (pin !== undefined) {
    const account = getEntityAccountForWrite(newState.accounts, pin);
    if (!account) throw new Error('PROFILE_PUBLIC_ACCOUNT_CANDIDATE_MISSING');
    applyEntityAccountEnvelopeUpdate(env, pin, account, { type: 'pinPublicAccount' });
  }
  newState.profile = {
    name: normalizeEntityName(profileData.name ?? newState.profile?.name, newState.entityId),
    isHub: newState.profile.isHub,
    ...(entityKind ? { entityKind } : {}),
    ...(canonicalSectors.length ? { sectors: canonicalSectors } : {}),
    avatar: profileData.avatar ?? newState.profile?.avatar ?? '',
    bio: profileData.bio ?? newState.profile?.bio ?? '',
    website: profileData.website ?? newState.profile?.website ?? '',
  };
  // Reducer replay must never perform network I/O. The runtime lifecycle observes
  // the committed profile fingerprint and advertises only after quorum commit.
  return { newState, outputs: [] };
};

// Token 0 cannot be a quote reference and a negative minimum trade has no
// meaning; the Entity document schema refuses both on every read, so
// committing one bricked the next restart. A spread that does not sum to 100%
// was silently ignored and an invalid quote authority halted the Runtime. Typed
// rejects before mutation; returns the normalized quote authority.
// Parity: Rust reject_invalid_hub_profile (entity-kernel local_control.rs).
const rejectInvalidOrderbookProfile = (data: EntityTxOf<'initOrderbookExt'>['data']): string => {
  const { referenceTokenId, minTradeSize, spreadDistribution } = data;
  if (referenceTokenId < 1) {
    throw rejectFailure('ORDERBOOK_REFERENCE_TOKEN_INVALID', `ORDERBOOK_REFERENCE_TOKEN_INVALID:${referenceTokenId}`);
  }
  if (minTradeSize < 0n) {
    throw rejectFailure('ORDERBOOK_MIN_TRADE_SIZE_NEGATIVE', `ORDERBOOK_MIN_TRADE_SIZE_NEGATIVE:${minTradeSize}`);
  }
  if (!validateSpreadDistribution(spreadDistribution)) {
    const total = spreadDistributionTotal(spreadDistribution);
    throw rejectFailure('ORDERBOOK_SPREAD_DISTRIBUTION_INVALID', `ORDERBOOK_SPREAD_DISTRIBUTION_INVALID:${total}`);
  }
  // The five shares are summed above, so any other count means a field that a restart refuses to read.
  const fields = Object.keys(spreadDistribution).length;
  if (fields !== 5) {
    throw rejectFailure('ORDERBOOK_SPREAD_DISTRIBUTION_FIELDS_INVALID', `ORDERBOOK_SPREAD_DISTRIBUTION_FIELDS_INVALID:${fields}`);
  }
  const usdQuoteAuthorityEntityId = normalizeEntityRef(data.usdQuoteAuthorityEntityId);
  if (!/^0x[0-9a-f]{64}$/.test(usdQuoteAuthorityEntityId)) {
    throw rejectFailure('ORDERBOOK_USD_QUOTE_AUTHORITY_INVALID', `ORDERBOOK_USD_QUOTE_AUTHORITY_INVALID:${usdQuoteAuthorityEntityId}`);
  }
  return usdQuoteAuthorityEntityId;
};

export const handleInitOrderbookExtEntityTx = (
  entityState: EntityState,
  entityTx: EntityTxOf<'initOrderbookExt'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const usdQuoteAuthorityEntityId = rejectInvalidOrderbookProfile(entityTx.data);
  if (entityState.orderbookExt) {
    return { newState: entityState, outputs: [] };
  }

  const hubProfile = {
    entityId: entityState.entityId,
    name: entityTx.data.name,
    spreadDistribution: entityTx.data.spreadDistribution,
    referenceTokenId: entityTx.data.referenceTokenId,
    usdQuoteAuthorityEntityId,
    minTradeSize: entityTx.data.minTradeSize,
  };

  const newState = prepareEntityTxState(entityState, mutableFrameState);
  newState.orderbookExt = createOrderbookExtState(hubProfile);

  return { newState, outputs: [] };
};

/** The schema of the command checked the list. The next frame goes to exactly these observers. */
export const handleSetObserversEntityTx = (
  entityState: EntityState,
  { data: { observers } }: EntityTxOf<'setObservers'>,
  mutableFrameState = false,
): BasicEntityTxResult => {
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  if (observers.length > 0) newState.observers = [...observers];
  else delete newState.observers;
  return { newState, outputs: [] };
};
