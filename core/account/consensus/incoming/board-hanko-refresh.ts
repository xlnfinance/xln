import type { AccountInput, AccountReplica } from '../../../types/account';
import { AccountInputEvidenceError } from '../../input/input-rejection';
import type { AccountInputSecurityContext } from '../dispute/deadline-policy';
import { accountInputBoardHankoRefresh } from '../flush';
import type { HandleAccountInputApplied } from '../types';
import { accountInputApplied } from '../result';
import {
  hasStoredCounterpartyDispute,
  type ValidatedCounterpartyDisputeHanko,
  validateCounterpartyDisputeHanko,
  verifyCounterpartyHanko,
} from '../dispute/hanko';

type BoardHankoRefreshPayload = NonNullable<ReturnType<typeof accountInputBoardHankoRefresh>>;

const invalidRefresh = (reason: string): AccountInputEvidenceError =>
  new AccountInputEvidenceError('ACCOUNT_INPUT_BOARD_HANKO_REFRESH_INVALID', `ACCOUNT_BOARD_HANKO_REFRESH_${reason}`);

const requireRefreshedBoardEpoch = (
  refresh: BoardHankoRefreshPayload,
  { counterpartyCertifiedBoard: certifiedBoard }: AccountInputSecurityContext,
): number => {
  const boardEpoch = Number(refresh.boardEpoch);
  // Registration is epoch 0; only a BoardActivated board can need a refresh.
  if (!Number.isSafeInteger(boardEpoch) || boardEpoch < 1) throw invalidRefresh(`BOARD_EPOCH_INVALID:${boardEpoch}`);
  if (!certifiedBoard) throw invalidRefresh('CERTIFIED_BOARD_MISSING');
  if (boardEpoch !== certifiedBoard.boardEpoch) {
    throw invalidRefresh(`BOARD_EPOCH_MISMATCH:${boardEpoch}:${certifiedBoard.boardEpoch}`);
  }
  return boardEpoch;
};

const validateRefreshedFrame = (
  account: AccountReplica,
  refresh: BoardHankoRefreshPayload,
  boardEpoch: number,
): { frameHeight: number; frameHash: string; frameHanko: string } => {
  const frameHeight = Number(refresh.height);
  const receivedHash = String(refresh.frameHash || '').toLowerCase();
  const previous = account.counterpartyBoardHankoRefresh;
  // Order refreshes by (boardEpoch, frameHeight): a late previous-board ACK can
  // commit h+1 after an honest refresh at (N, h), so the peer must still be able
  // to refresh (N, h+1) while never moving backwards in epoch or height.
  if (previous) {
    const sameEpoch = boardEpoch === previous.boardEpoch;
    const notNewer = boardEpoch < previous.boardEpoch || (sameEpoch && frameHeight <= previous.frameHeight);
    const exactRetry = sameEpoch && frameHeight === previous.frameHeight && receivedHash === previous.frameHash;
    if (notNewer && !exactRetry) {
      throw invalidRefresh(`BOARD_EPOCH_ORDER_INVALID:${boardEpoch}:${previous.boardEpoch}`);
    }
  }
  const currentHeight = Number(account.currentHeight);
  if (
    !Number.isSafeInteger(frameHeight)
    || frameHeight < 1
    || frameHeight !== currentHeight
    || frameHeight !== Number(account.currentFrame.height)
  ) throw invalidRefresh(`HEIGHT_MISMATCH:${frameHeight}:${currentHeight}`);
  const frameHash = String(account.currentFrame.stateHash || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(receivedHash) || receivedHash !== frameHash) {
    throw invalidRefresh(`FRAME_HASH_MISMATCH:${receivedHash || 'missing'}:${frameHash || 'missing'}`);
  }
  if (!refresh.frameHanko) throw invalidRefresh('FRAME_HANKO_MISSING');
  return { frameHeight, frameHash, frameHanko: refresh.frameHanko };
};

/** The new board signs the very proof that we hold from the old one, or none when we hold none. */
const verifyRefreshedDispute = async (
  account: AccountReplica,
  input: AccountInput,
  dispute: BoardHankoRefreshPayload['disputeHanko'],
  securityContext: AccountInputSecurityContext,
): Promise<ValidatedCounterpartyDisputeHanko | undefined> => {
  if (!dispute) {
    if (hasStoredCounterpartyDispute(account)) throw invalidRefresh('DISPUTE_HANKO_MISSING');
    return undefined;
  }
  if (
    dispute.hash.toLowerCase() !== account.counterpartyDisputeHash?.toLowerCase()
    || dispute.proofBodyHash.toLowerCase() !== account.counterpartyDisputeProofBodyHash?.toLowerCase()
    || dispute.proofNonce !== account.counterpartyDisputeProofNonce
    || dispute.proposerIsLeft !== account.counterpartyDisputeProofProposerIsLeft
  ) throw invalidRefresh('DISPUTE_MISMATCH');
  return validateCounterpartyDisputeHanko(
    account, input, dispute, 'ACCOUNT_BOARD_HANKO_REFRESH', securityContext, false,
  );
};

export const handleBoardHankoRefresh = async (
  account: AccountReplica,
  input: AccountInput,
  securityContext: AccountInputSecurityContext,
): Promise<HandleAccountInputApplied | undefined> => {
  const refresh = accountInputBoardHankoRefresh(input);
  if (!refresh) return undefined;
  if (
    input.fromEntityId.toLowerCase() !== account.proofHeader.toEntity.toLowerCase()
    || input.toEntityId.toLowerCase() !== account.proofHeader.fromEntity.toLowerCase()
  ) throw invalidRefresh(`PARTY_MISMATCH:${input.fromEntityId}:${input.toEntityId}`);
  const boardEpoch = requireRefreshedBoardEpoch(refresh, securityContext);
  const { frameHeight, frameHash, frameHanko } = validateRefreshedFrame(account, refresh, boardEpoch);
  const { valid } = await verifyCounterpartyHanko(securityContext, frameHanko, frameHash, input.fromEntityId, false);
  if (!valid) throw invalidRefresh('FRAME_HANKO_INVALID');
  const dispute = await verifyRefreshedDispute(account, input, refresh.disputeHanko, securityContext);

  // Witness rotation never changes bilateral money or the on-chain nonce.
  // Install authority metadata only after every supplied hash is verified.
  account.counterpartyFrameHanko = frameHanko;
  if (dispute) account.counterpartyDisputeProofHanko = dispute.hanko;
  account.counterpartyBoardHankoRefresh = { boardEpoch, frameHeight, frameHash };
  return accountInputApplied({
    events: [`🔐 Refreshed Account frame ${frameHeight} Hankos under the current board`],
  });
};
