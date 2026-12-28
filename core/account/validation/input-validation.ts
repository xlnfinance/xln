import {
  requireBoolean,
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireHanko,
  requireLowerHex,
  requireString,
} from '../../protocol/boundary-validation';
import type {
  AccountBoardHankoRefresh,
  AccountDisputeHanko,
  AccountAckFrame,
  AccountFrameProposal,
  AccountInput,
  AccountStateDomain,
} from '../../types/account';
import { requireCrossJurisdictionOpeningRefusal } from '../../extensions/cross-j/status';
import { decodeAccountFrame } from './frame-validation';
import { canonicalAccountDisputeConfig } from '../config/dispute-config';

const decodeAccountDomain = (value: unknown, code: string): AccountStateDomain => {
  const domain = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(domain, ['chainId', 'depositoryAddress'], [], `${code}_FIELDS`);
  return {
    chainId: requireBoundaryInteger(domain['chainId'], `${code}_CHAIN_ID`, 1),
    depositoryAddress: requireLowerHex(domain['depositoryAddress'], 20, `${code}_DEPOSITORY_ADDRESS`),
  };
};

const decodeAccountDisputeConfig = (
  value: unknown,
  code: string,
): AccountInput['disputeConfig'] => {
  const config = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    config,
    ['leftResponseSeconds', 'rightResponseSeconds'],
    [],
    `${code}_FIELDS`,
  );
  return canonicalAccountDisputeConfig({
    leftResponseSeconds: requireBoundaryInteger(
      config['leftResponseSeconds'],
      `${code}_LEFT_RESPONSE_SECONDS`,
      0,
    ),
    rightResponseSeconds: requireBoundaryInteger(
      config['rightResponseSeconds'],
      `${code}_RIGHT_RESPONSE_SECONDS`,
      0,
    ),
  });
};

const decodeDisputeHanko = (value: unknown, code: string): AccountDisputeHanko => {
  const disputeHanko = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    disputeHanko,
    ['hash', 'proofBodyHash', 'proofNonce', 'proposerIsLeft'],
    ['hanko'],
    `${code}_FIELDS`,
  );
  const hanko = disputeHanko['hanko'];
  return {
    ...(hanko === undefined ? {} : { hanko: requireHanko(hanko, `${code}_HANKO`) }),
    hash: requireLowerHex(disputeHanko['hash'], 32, `${code}_HASH`),
    proofBodyHash: requireLowerHex(disputeHanko['proofBodyHash'], 32, `${code}_PROOF_BODY_HASH`),
    proofNonce: requireBoundaryInteger(disputeHanko['proofNonce'], `${code}_PROOF_NONCE`),
    proposerIsLeft: requireBoolean(disputeHanko['proposerIsLeft'], `${code}_PROPOSER_IS_LEFT`),
  };
};

/** Both Hankos are attached after the hash they sign exists, so an unfinished local input lacks them. */
const decodeHankos = (
  record: Record<string, unknown>,
  code: string,
): Pick<AccountAckFrame, 'frameHanko' | 'disputeHanko'> => ({
  ...(record['frameHanko'] === undefined
    ? {}
    : { frameHanko: requireHanko(record['frameHanko'], `${code}_FRAME_HANKO`) }),
  ...(record['disputeHanko'] === undefined
    ? {}
    : { disputeHanko: decodeDisputeHanko(record['disputeHanko'], `${code}_DISPUTE_HANKO`) }),
});

const decodeAckFields = (ack: Record<string, unknown>, code: string): AccountAckFrame => ({
  height: requireBoundaryInteger(ack['height'], `${code}_HEIGHT`, 1),
  frameHash: requireLowerHex(ack['frameHash'], 32, `${code}_FRAME_HASH`),
  ...decodeHankos(ack, code),
});

const decodeAckFrame = (value: unknown, code: string): AccountAckFrame => {
  const ack = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(ack, ['height', 'frameHash'], ['frameHanko', 'disputeHanko'], `${code}_FIELDS`);
  return decodeAckFields(ack, code);
};

const decodeFrameProposal = (value: unknown, code: string): AccountFrameProposal => {
  const proposal = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(proposal, ['frame'], ['frameHanko', 'disputeHanko'], `${code}_FIELDS`);
  const frame = decodeAccountFrame(proposal['frame'], `${code}_FRAME`);
  // Height 0 is the empty Account of a store; nobody proposes it.
  if (frame.height === 0) throw new Error(`${code}_FRAME_HEIGHT`);
  return { frame, ...decodeHankos(proposal, code) };
};

const decodeBoardHankoRefresh = (value: unknown, code: string): AccountBoardHankoRefresh => {
  const refresh = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(
    refresh,
    ['height', 'frameHash', 'boardEpoch'],
    ['frameHanko', 'disputeHanko'],
    `${code}_FIELDS`,
  );
  return {
    ...decodeAckFields(refresh, `${code}_ACK`),
    boardEpoch: requireBoundaryInteger(refresh['boardEpoch'], `${code}_BOARD_EPOCH`),
  };
};

/**
 * Decode an Account input before it can enter Entity replay.
 *
 * A signed Account frame is still untrusted bytes at a storage or transport
 * boundary. Exact decoding here prevents a valid outer EntityTx tag from
 * smuggling malformed ACK, proposal, dispute, or board-hanko-refresh data into the
 * bilateral reducer.
 */
export const decodeAccountInput = (value: unknown, code: string): AccountInput => {
  const input = requireBoundaryRecord(value, code);
  const kind = requireString(input['kind'], `${code}_KIND`);
  const watchSeed = input['watchSeed'];
  const base = {
    fromEntityId: requireLowerHex(input['fromEntityId'], 32, `${code}_FROM_ENTITY_ID`),
    toEntityId: requireLowerHex(input['toEntityId'], 32, `${code}_TO_ENTITY_ID`),
    domain: decodeAccountDomain(input['domain'], `${code}_DOMAIN`),
    disputeConfig: decodeAccountDisputeConfig(input['disputeConfig'], `${code}_DISPUTE_CONFIG`),
    ...(watchSeed === undefined ? {} : { watchSeed: requireLowerHex(watchSeed, 32, `${code}_WATCH_SEED`) }),
  };
  const requireKeys = (payload: string, ...optional: string[]): void => requireExactBoundaryKeys(
    input,
    ['kind', 'fromEntityId', 'toEntityId', 'domain', 'disputeConfig', payload],
    ['watchSeed', ...optional],
    `${code}_FIELDS`,
  );

  switch (kind) {
    case 'ack':
      requireKeys('ack');
      return { ...base, kind, ack: decodeAckFrame(input['ack'], `${code}_ACK`) };
    case 'ack_frame': {
      requireKeys('proposal', 'ack', 'openingRefusal');
      const ack = input['ack'] === undefined ? undefined : decodeAckFrame(input['ack'], `${code}_ACK`);
      const proposal = decodeFrameProposal(input['proposal'], `${code}_PROPOSAL`);
      return {
        ...base,
        kind,
        ...(ack === undefined ? {} : { ack }),
        ...(input['openingRefusal'] === undefined ? {} : {
          openingRefusal: requireCrossJurisdictionOpeningRefusal(input['openingRefusal'], `${code}_OPENING_REFUSAL`),
        }),
        proposal,
      };
    }
    case 'dispute':
      requireKeys('disputeHanko');
      return { ...base, kind, disputeHanko: decodeDisputeHanko(input['disputeHanko'], `${code}_DISPUTE_HANKO`) };
    case 'board_hanko_refresh':
      requireKeys('boardHankoRefresh');
      return { ...base, kind, boardHankoRefresh: decodeBoardHankoRefresh(input['boardHankoRefresh'], `${code}_BOARD_HANKO_REFRESH`) };
    case 'txs':
      throw new Error(`${code}_LOCAL_INPUT_FORBIDDEN`);
    default:
      throw new Error(`${code}_KIND_INVALID:${kind}`);
  }
};
