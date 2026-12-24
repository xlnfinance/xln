import type { AccountDisputeHanko, AccountAckFrame, AccountFrameProposal, AccountBoardHankoRefresh, AccountInput } from '../../types/account';
import type { CrossJurisdictionOpeningRefusal } from '../../types/cross-jurisdiction';

export const accountInputAck = (input: AccountInput): AccountAckFrame | undefined =>
  input.kind === 'ack' || input.kind === 'ack_frame' ? input.ack : undefined;

export const accountInputProposal = (input: AccountInput): AccountFrameProposal | undefined =>
  input.kind === 'ack_frame' ? input.proposal : undefined;

/** Why the order of this frame did not open. Its sibling does not travel with it any more. */
export const accountInputOpeningRefusal = (input: AccountInput): CrossJurisdictionOpeningRefusal | undefined =>
  input.kind === 'ack_frame' ? input.openingRefusal : undefined;

export const accountInputDisputeHanko = (input: AccountInput): AccountDisputeHanko | undefined =>
  input.kind === 'dispute'
    ? input.disputeHanko
    : input.kind === 'board_hanko_refresh'
      ? input.boardHankoRefresh.disputeHanko
      : undefined;

export const accountInputBoardHankoRefresh = (input: AccountInput): AccountBoardHankoRefresh | undefined =>
  input.kind === 'board_hanko_refresh' ? input.boardHankoRefresh : undefined;

export const accountInputReferenceHeight = (input: AccountInput): number | undefined =>
  accountInputAck(input)?.height ??
  accountInputProposal(input)?.frame.height ??
  accountInputBoardHankoRefresh(input)?.height;
