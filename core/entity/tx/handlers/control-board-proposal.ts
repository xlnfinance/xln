import { ethers } from 'ethers';

import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityState } from '../../types';
import { hashBoardProposalHankoPayload } from '../../../hanko/onchain-domain';
import { verifyHankoForHash } from '../../../hanko/signing';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';
import { isNumberedEntity, toEntityId } from '../../../protocol/identity';
import { toBoardHash } from '../../../protocol/hashes';
import { canonicalConsensusValuesEqual } from '../../../protocol/serialization/binary-codec';
import { LIMITS } from '../../../config/constants';
import { decodeBoard, encodeBoard, hashBoard } from '../../factory';
import { compareStableText } from '../../../protocol/serialization';
import { addMessage } from '../../frame-events';
import { getEntityLeaderState } from '../../consensus/leader';
import type { EntityTxHandler, EntityTxOf } from '../apply';
import { requireConfiguredJurisdiction, requireRegistryDomain } from './j-batch/configured-jurisdiction';

type ControlProposalTx = EntityTxOf<'entityRegistryProposeControlBoard'>;
const BOARD_AUTHORITY = 0;
const CONTROL_AUTHORITY = 1;
const MAX_SUPPORTER_VOTES = 256;

const canonicalEntityId = (value: string): string => toEntityId(value).toLowerCase();

const requireActionNonce = (value: bigint): bigint => {
  if (typeof value !== 'bigint' || value <= 0n || value > ethers.MaxUint256) {
    throw new Error(`CONTROL_BOARD_PROPOSAL_NONCE_INVALID:${String(value)}`);
  }
  return value;
};

const requireTargetBoard = (state: EntityState, env: EntityRuntimeContext, targetEntityId: string, code: string) => {
  const record = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), targetEntityId);
  if (!record) throw new Error(`${code}:${targetEntityId}`);
  return record;
};

const requireSubmitter = (state: EntityState, code: string): string => {
  const signerId = getEntityLeaderState(state).activeValidatorId;
  if (!signerId) throw new Error(code);
  return signerId;
};

// Delaware's written-consent model permits holders of the required voting
// power to act without a meeting or outgoing-board approval (8 Del. C. § 228).
// Here each Entity signs the exact proposal hash under its current board; the
// contract reads its settled CONTROL reserve at execution and counts it once.
// https://delcode.delaware.gov/title8/c001/sc07/
const verifyControlSupporterVotes = async (
  entityState: EntityState,
  env: EntityRuntimeContext,
  proposalHash: string,
  shareholderEntityId: string,
  suppliedVotes: NonNullable<ControlProposalTx['data']['supporterVotes']>,
): Promise<Array<{ entityId: string; hankoSignature?: string }>> => {
  if (suppliedVotes.length >= MAX_SUPPORTER_VOTES) {
    throw new Error(`CONTROL_BOARD_PROPOSAL_SUPPORTERS_OVERSIZED:${suppliedVotes.length}`);
  }
  const nodeStore = getCertifiedBoardNodeStore(env);
  const supporterVotes: Array<{ entityId: string; hankoSignature?: string }> = [];
  for (const vote of suppliedVotes) {
    const entityId = canonicalEntityId(vote.entityId);
    if (entityId === shareholderEntityId || supporterVotes.some((entry) => entry.entityId === entityId)) {
      throw new Error(`CONTROL_BOARD_PROPOSAL_SUPPORTER_DUPLICATE:${entityId}`);
    }
    const record = resolveObserverCertifiedBoardRecord(entityState, nodeStore, entityId);
    // Match EntityRegistry.sol:907-909: a lazy Entity's entityId IS its boardHash,
    // so it can co-sign a CONTROL proposal without a separate registry record.
    const registeredBoardHash = record
      ? record.boardHash
      : !isNumberedEntity(toEntityId(entityId))
        ? toBoardHash(entityId)
        : null;
    if (!registeredBoardHash) throw new Error(`CONTROL_BOARD_PROPOSAL_SUPPORTER_AUTHORITY_MISSING:${entityId}`);
    const verified = await verifyHankoForHash(vote.hankoSignature, proposalHash, entityId, env, {
      registeredBoardHash,
      allowPreviousBoard: false,
      observerState: entityState,
    });
    if (!verified.valid) throw new Error(`CONTROL_BOARD_PROPOSAL_SUPPORTER_HANKO_INVALID:${entityId}`);
    supporterVotes.push({ entityId, hankoSignature: vote.hankoSignature });
  }
  supporterVotes.push({ entityId: shareholderEntityId });
  return supporterVotes.sort((left, right) => compareStableText(left.entityId, right.entityId));
};

const resolveProposalAuthorityCode = (
  authorityRaw: string | undefined,
  targetEntityId: string,
  shareholderEntityId: string,
  supporterCount: number,
): 0 | 1 => {
  const authority = authorityRaw ?? 'control';
  if (authority !== 'board' && authority !== 'control') {
    throw new Error(`CONTROL_BOARD_PROPOSAL_AUTHORITY_INVALID:${String(authority)}`);
  }
  if (authority === 'control') return CONTROL_AUTHORITY;
  if (targetEntityId !== shareholderEntityId) {
    throw new Error(`CONTROL_BOARD_PROPOSAL_BOARD_TARGET_MISMATCH:${targetEntityId}:${shareholderEntityId}`);
  }
  if (supporterCount > 0) throw new Error('CONTROL_BOARD_PROPOSAL_BOARD_SUPPORTERS_FORBIDDEN');
  return BOARD_AUTHORITY;
};

/** Only a board that this Runtime can serve after its activation may be proposed from here. */
const encodeProposedBoard = (board: ControlProposalTx['data']['board']): string => {
  const encodedBoard = encodeBoard({ mode: 'proposer-based', ...board });
  if (board.validators.length > LIMITS.MAX_VALIDATORS || !canonicalConsensusValuesEqual(decodeBoard(encodedBoard), board)) {
    throw new Error('CONTROL_BOARD_PROPOSAL_BOARD_INVALID');
  }
  return encodedBoard;
};

export const handleEntityRegistryProposeControlBoard: EntityTxHandler<'entityRegistryProposeControlBoard'> = async (
  newState,
  { data },
  env,
) => {
  const { jurisdiction, chainId, entityRegistryAddress } = requireRegistryDomain(env, newState, 'CONTROL_BOARD_PROPOSAL');
  const targetEntityId = canonicalEntityId(data.targetEntityId);
  const shareholderEntityId = canonicalEntityId(newState.entityId);
  const encodedBoard = encodeProposedBoard(data.board);
  const newBoardHash = toBoardHash(hashBoard(encodedBoard));
  const actionNonce = requireActionNonce(data.actionNonce);
  const suppliedVotes = data.supporterVotes ?? [];
  const authority = resolveProposalAuthorityCode(
    data.authority, targetEntityId, shareholderEntityId, suppliedVotes.length,
  );
  const { boardEpoch } = requireTargetBoard(
    newState, env, targetEntityId, 'CONTROL_BOARD_PROPOSAL_TARGET_AUTHORITY_MISSING',
  );
  const proposalHash = hashBoardProposalHankoPayload(
    { chainId, entityRegistryAddress, boardEpoch },
    { entityId: targetEntityId, newBoardHash, authority, actionNonce },
  ).toLowerCase();
  const supporterVotes = await verifyControlSupporterVotes(
    newState, env, proposalHash, shareholderEntityId, suppliedVotes,
  );
  const signerId = requireSubmitter(newState, 'CONTROL_BOARD_PROPOSAL_SUBMITTER_MISSING');
  const byBoard = authority === BOARD_AUTHORITY;
  addMessage(
    newState,
    byBoard
      ? `🗳️ BOARD rotation → ${newBoardHash.slice(0, 10)}`
      : `🗳️ CONTROL vote ${shareholderEntityId.slice(-4)} → ${targetEntityId.slice(-4)}`,
  );
  return {
    newState,
    outputs: [],
    jOutputs: [{
      jurisdictionName: jurisdiction.name,
      jTxs: [{
        type: 'entityRegistryProposeControlBoard',
        entityId: shareholderEntityId,
        data: {
          targetEntityId,
          encodedBoard,
          boardEpoch: BigInt(boardEpoch),
          actionNonce,
          proposalHash,
          supporterVotes,
          signerId,
          ...(byBoard ? { authority: BOARD_AUTHORITY } : {}),
        },
        timestamp: newState.timestamp,
      }],
    }],
    hashesToSign: [{
      hash: proposalHash,
      type: 'entityRegistryAction',
      context: `${byBoard ? 'board' : 'controlBoard'}:${targetEntityId.slice(-4)}:nonce:${actionNonce}`,
    }],
  };
};

export const handleEntityRegistryActivateBoard: EntityTxHandler<'entityRegistryActivateBoard'> = (
  newState,
  { data },
  env,
) => {
  const jurisdiction = requireConfiguredJurisdiction(env, newState, 'CONTROL_BOARD_ACTIVATION');
  const targetEntityId = canonicalEntityId(data.targetEntityId);
  requireTargetBoard(newState, env, targetEntityId, 'CONTROL_BOARD_ACTIVATION_TARGET_MISSING');
  const signerId = requireSubmitter(newState, 'CONTROL_BOARD_ACTIVATION_SUBMITTER_MISSING');
  addMessage(newState, `🔐 Activate board ${targetEntityId.slice(-4)}`);
  return {
    newState,
    outputs: [],
    jOutputs: [{
      jurisdictionName: jurisdiction.name,
      jTxs: [{
        type: 'entityRegistryActivateBoard',
        entityId: newState.entityId,
        data: { targetEntityId, signerId },
        timestamp: newState.timestamp,
      }],
    }],
  };
};
