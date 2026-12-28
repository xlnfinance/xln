import { refuse } from '../../processing/failures';

import { createOrderbookExtState, spreadDistributionTotal, validateSpreadDistribution } from '../../../../books/swap';
import type { Proposal } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { EntityTxHandler, EntityTxOf } from '../../apply';
import {
  isProfileEntityKind,
  isProfileEntitySector,
  normalizeEntityName,
} from '../../../profile';
import { compareStableText } from '../../../../protocol/serialization';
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

export const handleChatEntityTx: EntityTxHandler<'chat'> = (newState, { data }) => {
  const { from, message } = data;
  if (message.length === 0 || message.length > 1000) {
    basicLog.warn('chat.rejected', { from, length: message.length });
    return { newState, outputs: [] };
  }

  addTextMessage(newState, from, message);

  return { newState, outputs: [] };
};

export const handleChatMessageEntityTx: EntityTxHandler<'chatMessage'> = (newState, { data }) => {
  addMessage(newState, data.message);
  return { newState, outputs: [] };
};

export const handleProposeEntityTx: EntityTxHandler<'propose'> = (newState, { data }, env) => {
  const proposer = data.proposer.trim().toLowerCase();
  const shares = resolveCanonicalEntityBoardShares(newState.config);
  const proposerPower = shares.bySigner.get(proposer);
  if (proposerPower === undefined) throw refuse('ENTITY_PROPOSAL_PROPOSER_UNKNOWN', proposer);
  const board = resolveEntityCommandBoard(env, newState);
  const action = assertEntityProposalAction(data.action);
  assertEntityProposalCapacity(newState, proposer);
  const { proposalId, actionHash } = generateProposalIdentity(env, action, proposer, newState);
  if (newState.proposals.has(proposalId)) throw refuse('ENTITY_PROPOSAL_DUPLICATE', proposalId);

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
    votes: new Map([[proposer, 'yes']]),
    created: newState.timestamp,
  };

  const shouldExecuteImmediately = proposerPower >= newState.config.threshold;
  for (const [id, closed] of newState.proposals) {
    if (closed.refused !== undefined && closed.proposer === proposer) newState.proposals.delete(id);
  }

  // Presence is pending. The next certified frame records completion; keeping
  // a terminal proposal here would re-hash the same body forever.
  if (shouldExecuteImmediately) executeProposal(newState, proposal);
  else newState.proposals.set(proposalId, proposal);
  basicLog.debug(shouldExecuteImmediately ? 'proposal.executed_immediately' : 'proposal.pending_votes', {
    proposal: shortHash(proposalId),
    proposer: shortId(proposer),
    proposerPower: proposerPower.toString(),
    threshold: newState.config.threshold.toString(),
  });

  return {
    newState,
    outputs: [],
    ...(shouldExecuteImmediately && action.type === 'entity_transaction'
      ? { approvedEntityTxs: structuredClone(action.data.txs) }
      : {}),
  };
};

export const handleVoteEntityTx: EntityTxHandler<'vote'> = (newState, { data }, env) => {
  const { proposalId, choice, comment } = data;
  if (comment !== undefined && (typeof comment !== 'string' || comment.length > 280)) {
    throw refuse('ENTITY_PROPOSAL_COMMENT_TOO_LONG', String(comment).length);
  }
  const voter = data.voter.trim().toLowerCase();
  const proposal = newState.proposals.get(proposalId);

  if (!proposal) throw refuse('ENTITY_PROPOSAL_VOTE_TARGET_MISSING', proposalId);
  if (proposal.refused !== undefined) throw refuse('ENTITY_PROPOSAL_CLOSED', proposalId);
  const shares = resolveCanonicalEntityBoardShares(newState.config);
  if (!shares.bySigner.has(voter)) throw refuse('ENTITY_PROPOSAL_VOTER_UNKNOWN', voter);
  const board = resolveEntityCommandBoard(env, newState);
  if (proposal.boardHash.toLowerCase() !== board.boardHash) {
    throw refuse('ENTITY_PROPOSAL_BOARD_MISMATCH', proposalId, proposal.boardHash, board.boardHash);
  }
  if (proposal.boardEpoch !== board.boardEpoch) {
    throw refuse('ENTITY_PROPOSAL_EPOCH_MISMATCH', proposalId, proposal.boardEpoch, board.boardEpoch);
  }
  if (proposal.votes.has(voter)) throw refuse('ENTITY_PROPOSAL_DUPLICATE_VOTE', proposalId, voter);

  basicLog.debug('vote.received', { proposal: shortHash(proposalId), voter: shortId(voter), choice });

  const votes = new Map(proposal.votes);
  votes.set(voter, comment !== undefined ? { choice, comment } : choice);
  const updatedProposal = { ...proposal, votes };

  const votePower = (choiceToCount: 'yes' | 'no' | 'abstain'): bigint =>
    [...votes].reduce((total, [signerId, rawVote]) => {
      const vote = typeof rawVote === 'object' ? rawVote.choice : rawVote;
      return vote === choiceToCount ? total + (shares.bySigner.get(signerId) ?? 0n) : total;
    }, 0n);
  const totalYesPower = votePower('yes');
  const totalNoPower = votePower('no');
  const totalAbstainPower = votePower('abstain');

  const totalShares = shares.total;
  const noPowerToBlockQuorum = totalShares - newState.config.threshold + 1n;
  const percentage = ((Number(totalYesPower) / Number(newState.config.threshold)) * 100).toFixed(1);
  basicLog.debug('vote.tally', {
    proposal: shortHash(proposalId),
    totalYesPower: totalYesPower.toString(),
    totalNoPower: totalNoPower.toString(),
    totalAbstainPower: totalAbstainPower.toString(),
    noPowerToBlockQuorum: noPowerToBlockQuorum.toString(),
    totalShares: totalShares.toString(),
    threshold: newState.config.threshold.toString(),
    thresholdPercent: percentage,
  });

  if (totalYesPower >= newState.config.threshold) {
    executeProposal(newState, updatedProposal);
    newState.proposals.delete(proposalId);
    return {
      newState,
      outputs: [],
      ...(updatedProposal.action.type === 'entity_transaction'
        ? { approvedEntityTxs: structuredClone(updatedProposal.action.data.txs), approvedDraft: updatedProposal }
        : {}),
    };
  }

  // Reject as soon as the remaining possible yes power (total - no - abstain)
  // cannot reach the exact threshold configured by this board.
  if (totalNoPower + totalAbstainPower >= noPowerToBlockQuorum) {
    newState.proposals.delete(proposalId);
    // State keeps no rejected request, so without this event the director who asked would only see it vanish.
    const asked: EntityTx = { type: 'propose', data: { proposer: proposal.proposer, action: proposal.action } };
    return {
      newState,
      outputs: [],
      candidateEffects: commandRefusedEvents(newState.entityId, asked, 'ENTITY_PROPOSAL_VOTED_DOWN'),
    };
  }

  newState.proposals.set(proposalId, updatedProposal);
  return { newState, outputs: [] };
};

export const handleProfileUpdateEntityTx: EntityTxHandler<'profile-update'> = (newState, { data }, env) => {
  const { profile: profileData, pinPublicAccount: pin } = data;
  if (!profileData || profileData.entityId !== newState.entityId) {
    throw refuse('PROFILE_UPDATE_INVALID_ENTITY', ` expected=${newState.entityId} got=${String(profileData?.entityId || '')}`);
  }
  for (const field of ['name', 'avatar', 'bio', 'website'] as const) {
    const text: unknown = profileData[field];
    if (text !== undefined && typeof text !== 'string') throw refuse('PROFILE_UPDATE_TEXT_INVALID', field);
  }
  const entityKind = profileData.entityKind === undefined
    ? newState.profile.entityKind
    : profileData.entityKind ?? undefined;
  if (entityKind !== undefined && !isProfileEntityKind(entityKind)) {
    throw refuse('PROFILE_UPDATE_ENTITY_KIND_INVALID', String(entityKind));
  }
  const sectors = profileData.sectors === undefined ? newState.profile.sectors ?? [] : profileData.sectors;
  if (!Array.isArray(sectors) || sectors.length > 4 || sectors.some(value => !isProfileEntitySector(value))) {
    throw new Error('PROFILE_UPDATE_ENTITY_SECTORS_INVALID');
  }
  const canonicalSectors = [...sectors].sort(compareStableText);
  if (new Set(sectors).size !== sectors.length || canonicalSectors.some((value, index) => value !== sectors[index])) {
    throw refuse('PROFILE_UPDATE_ENTITY_SECTORS_NONCANONICAL');
  }
  if (pin !== undefined) {
    const account = isValidEntityId(pin) ? newState.accounts.get(pin) : undefined;
    const jurisdiction = newState.config.jurisdiction;
    if (
      !newState.profile.isHub || !account || account.status !== 'active' ||
      !(account.currentHeight > 0) || !jurisdiction ||
      !sameAccountStateDomain(account.state.domain, accountStateDomainFromJurisdiction(jurisdiction))
    ) throw refuse('PROFILE_PUBLIC_ACCOUNT_INVALID');
  }
  if (pin !== undefined) {
    const account = getEntityAccountForWrite(newState.accounts, pin);
    if (!account) throw new Error('PROFILE_PUBLIC_ACCOUNT_CANDIDATE_MISSING');
    applyEntityAccountEnvelopeUpdate(env, pin, account, { type: 'pinPublicAccount' });
  }
  newState.profile = {
    name: normalizeEntityName(profileData.name ?? newState.profile.name, newState.entityId),
    isHub: newState.profile.isHub,
    ...(entityKind ? { entityKind } : {}),
    ...(canonicalSectors.length ? { sectors: canonicalSectors } : {}),
    avatar: profileData.avatar ?? newState.profile.avatar ?? '',
    bio: profileData.bio ?? newState.profile.bio ?? '',
    website: profileData.website ?? newState.profile.website ?? '',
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
    throw refuse('ORDERBOOK_REFERENCE_TOKEN_INVALID', referenceTokenId);
  }
  if (minTradeSize < 0n) {
    throw refuse('ORDERBOOK_MIN_TRADE_SIZE_NEGATIVE', minTradeSize);
  }
  if (!validateSpreadDistribution(spreadDistribution)) {
    const total = spreadDistributionTotal(spreadDistribution);
    throw refuse('ORDERBOOK_SPREAD_DISTRIBUTION_INVALID', total);
  }
  // The five shares are summed above, so any other count means a field that a restart refuses to read.
  const fields = Object.keys(spreadDistribution).length;
  if (fields !== 5) {
    throw refuse('ORDERBOOK_SPREAD_DISTRIBUTION_FIELDS_INVALID', fields);
  }
  const usdQuoteAuthorityEntityId = normalizeEntityRef(data.usdQuoteAuthorityEntityId);
  if (!/^0x[0-9a-f]{64}$/.test(usdQuoteAuthorityEntityId)) {
    throw refuse('ORDERBOOK_USD_QUOTE_AUTHORITY_INVALID', usdQuoteAuthorityEntityId);
  }
  return usdQuoteAuthorityEntityId;
};

export const handleInitOrderbookExtEntityTx: EntityTxHandler<'initOrderbookExt'> = (newState, { data }) => {
  const usdQuoteAuthorityEntityId = rejectInvalidOrderbookProfile(data);
  const { name, spreadDistribution, referenceTokenId, minTradeSize } = data;
  newState.orderbookExt ??= createOrderbookExtState({
    entityId: newState.entityId, name, spreadDistribution, referenceTokenId, usdQuoteAuthorityEntityId, minTradeSize,
  });
  return { newState, outputs: [] };
};

/** The schema of the command checked the list. The next frame goes to exactly these observers. */
export const handleSetObserversEntityTx: EntityTxHandler<'setObservers'> = (newState, { data: { observers } }) => {
  if (observers.length > 0) newState.observers = [...observers];
  else delete newState.observers;
  return { newState, outputs: [] };
};
