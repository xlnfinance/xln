import type { applyAccountInput, AccountInputSecurityContext } from '../../../../account/consensus';
import { accountInputFailureMessage, isAccountInputDispute } from '../../../../account/consensus/result';
import { accountInputAck, accountInputProposal } from '../../../../account/consensus/flush';
import { addMessage } from '../../../frame-events';
import { AccountFrameRejectionError, refusedAccountInput } from '../../../account/refused-input';
import { getInboundAccountProposalPreRejectError, refusedAccountFrames } from '../../../account/inbound-pre-reject';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../../jurisdiction/machine/board-registry';
import { verifyHankoForHash } from '../../../../hanko/signing';
import { countOp } from '../../../../support/performance/op-counters';
import { applyCommittedAccountInput, type AccountInputContext, type AccountInputFlushWork } from './committed-input';
import { handleUnsafeAccountFrame } from './dispute-input';

const accountHandlerLog = createStructuredLogger('account.handler');

type AccountConsensusResult = Awaited<ReturnType<typeof applyAccountInput>>;

/** Everything the Account machine asks its Entity while it judges this input. */
export const accountInputSecurityContext = (
  { env, state, input, account, counterpartyId, options }: AccountInputContext,
): AccountInputSecurityContext => {
  const preState = env.accountAuthorityEntityStage?.peekInboundPreState?.(input.fromEntityId, input);
  const preRejectError = getInboundAccountProposalPreRejectError(
    state,
    account,
    input,
    preState?.locks ?? account.state.locks,
    preState?.currentHeight ?? account.currentHeight,
    options.bookIntentSlot,
    options.frameStart,
  );
  if (preRejectError) throw new AccountFrameRejectionError(preRejectError);
  // Outside an Entity frame the input stands alone and is judged on the state it meets.
  const refusalReason = (options.refusedFrames ?? refusedAccountFrames(state, [input])).get(input);
  if (
    !accountInputAck(input) && !accountInputProposal(input)
    && input.kind !== 'dispute' && input.kind !== 'board_hanko_refresh'
  ) {
    const [from, to] = [shortId(input.fromEntityId), shortId(input.toEntityId)];
    accountHandlerLog.error('input.empty', { from, to });
    throw new AccountFrameRejectionError(`ACCOUNT_INPUT_EMPTY: from=${from} to=${to}`);
  }
  const certifiedBoard = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), input.fromEntityId);
  const { entityFrameStartAccounts } = options;
  const chainId = state.config.jurisdiction?.chainId;
  return {
    entityTimestamp: state.timestamp,
    finalizedJHeight: state.lastFinalizedJHeight ?? 0,
    owningEntityIsHub: Boolean(state.hubRebalanceConfig),
    ...(entityFrameStartAccounts !== undefined
      ? {
          entityFrameStartAccountHeight: entityFrameStartAccounts.get(counterpartyId)?.currentHeight ?? 0,
          entityFrameStartLastAckHeight: entityFrameStartAccounts.get(counterpartyId)?.lastOutboundAckFrame?.height ?? 0,
        }
      : {}),
    ...(chainId !== undefined ? { chainId } : {}),
    ...(refusalReason === undefined ? {} : { refusalReason }),
    verifyHanko: (hanko, hash, expectedEntityId, authority) =>
      verifyHankoForHash(hanko, hash, expectedEntityId, env, { ...authority, observerState: state }),
    ...(certifiedBoard
      ? { counterpartyCertifiedBoard: { boardHash: certifiedBoard.boardHash, boardEpoch: certifiedBoard.boardEpoch } }
      : {}),
  };
};

export const finishAccountConsensusInput = async (
  context: AccountInputContext,
  result: AccountConsensusResult,
): Promise<AccountInputFlushWork | undefined> => {
  if (result.ok) return applyCommittedAccountInput(context, result);
  const hasCommittedPart = (result.committedFrames?.length ?? 0) > 0 || result.pendingFrameWithdrawn;
  if (isAccountInputDispute(result)) {
    // Publish the certified ACK prefix, or the end of our refused frame, through the same financial followup
    // path before freezing the invalid successor. Never reapply its Account transactions.
    if (hasCommittedPart) applyCommittedAccountInput(context, result);
    await handleUnsafeAccountFrame(context, result.disputeRequired);
    return undefined;
  }
  const { fromEntityId } = context.input;
  if (!hasCommittedPart) throw refusedAccountInput(fromEntityId, result);
  // The event is part of the signed frame, and each engine words a bad signature its own way.
  addMessage(context.state, '❌ Rejected bundled account frame');
  accountHandlerLog.warn('frame.bundled_rejected', { from: shortId(fromEntityId), error: accountInputFailureMessage(result) });
  if (result.rejection.kind === 'input') countOp(`account.input.rejected.${result.rejection.code}`);
  return applyCommittedAccountInput(context, result);
};
