import type { AccountInput, AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { AccountConsensusContext } from '../../../../account/consensus/context';
import type { AccountWithdrawal } from '../../../../account/consensus/types';
import {
  applyAccountInput,
  type AccountInputSecurityContext,
} from '../../../../account/consensus';
import {
  accountInputFailureMessage,
  assertNeverAccountResult,
  isAccountInputDispute,
} from '../../../../account/consensus/result';
import {
  accountInputAck,
  accountInputProposal,
} from '../../../../account/consensus/flush';
import { addMessage } from '../../../frame-events';
import { AccountFrameRejectionError, refusedAccountInput } from '../../../account/refused-input';
import { getInboundAccountProposalPreRejectError, refusedAccountFrames } from '../../../account/inbound-pre-reject';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../../jurisdiction/machine/board-registry';
import { verifyHankoForHash } from '../../../../hanko/signing';
import type { ApplyEntityTxOptions } from '../../apply';
import { countOp } from '../../../../support/performance/op-counters';
import {
  applyCommittedAccountInput,
  type CommittedAccountEffects,
} from './committed-input';
import { handleUnsafeAccountFrame } from './dispute-input';
import {
  buildAccountHandlerResult,
  type AccountHandlerResult,
} from './lifecycle/result';

const accountHandlerLog = createStructuredLogger('account.handler');

export type AccountInputPhaseContext = {
  env: EntityRuntimeContext;
  accountConsensusContext: AccountConsensusContext;
  state: EntityState;
  input: AccountInput;
  account: AccountReplica;
  counterpartyId: string;
  createdAccount: boolean;
  effects: CommittedAccountEffects;
  options?: ApplyEntityTxOptions;
  checkpointProfile(label: string): void;
};

type AccountConsensusOutcome = {
  forceAccountFlush?: boolean;
  forcedAccountInput?: AccountInput;
  terminalResult?: AccountHandlerResult;
};

export type PreparedAccountConsensusRun = Readonly<{
  securityContext: AccountInputSecurityContext;
}>;

const rejectEmptyAccountInput = (context: AccountInputPhaseContext): never => {
  const { state, input } = context;
  const error =
    `ACCOUNT_INPUT_EMPTY: from=${shortId(input.fromEntityId)} ` +
    `to=${shortId(input.toEntityId)}`;
  accountHandlerLog.error('input.empty', {
    from: shortId(input.fromEntityId),
    to: shortId(input.toEntityId),
  });
  addMessage(state, `❌ ${error}`);
  throw new AccountFrameRejectionError(error);
};

const finishCommittedAccountInput = async (
  context: AccountInputPhaseContext,
  result: Omit<Extract<Awaited<ReturnType<typeof applyAccountInput>>, { ok: true }>, 'ok'>
    | Pick<
        Extract<Awaited<ReturnType<typeof applyAccountInput>>, { disposition: 'rejected' }>,
        'committedFrames' | 'candidateEffects' | 'timedOutHashlocks' | 'events' | keyof AccountWithdrawal
      >,
): Promise<AccountConsensusOutcome> => {
  const { env, state, input, account, counterpartyId, createdAccount, effects, options } = context;
  const flushWork = await applyCommittedAccountInput({
    env,
    state,
    input,
    account,
    counterpartyId,
    createdAccount,
    result,
    effects,
    ...(options ? { options } : {}),
    checkpointProfile: context.checkpointProfile,
  });
  context.checkpointProfile('postConsensus');
  return {
    ...(flushWork === undefined ? {} : { forceAccountFlush: flushWork.force }),
    ...(flushWork?.response === undefined ? {} : { forcedAccountInput: flushWork.response }),
  };
};

const finishDisputedAccountInput = async (
  context: AccountInputPhaseContext,
  result: Extract<Awaited<ReturnType<typeof applyAccountInput>>, { disposition: 'dispute' }>,
): Promise<AccountConsensusOutcome> => {
  const { env, state, input, account, counterpartyId, createdAccount, effects } = context;
  // Publish the certified ACK prefix, or the end of our refused frame, through the same financial followup
  // path before freezing the invalid successor. Never reapply its Account transactions.
  if (result.committedFrames?.length || result.pendingFrameWithdrawn) await finishCommittedAccountInput(context, result);
  const bookIntentSlot = context.options?.bookIntentSlot;
  const unsafe = await handleUnsafeAccountFrame({
    env,
    state,
    input,
    account,
    counterpartyId,
    createdAccount,
    dispute: result.disputeRequired,
    effects,
    ...(bookIntentSlot ? { bookIntentSlot } : {}),
  });
  return {
    terminalResult: buildAccountHandlerResult(
      unsafe.newState,
      { ...effects, outputs: unsafe.outputs },
      undefined,
      undefined,
    ),
  };
};

const finishRejectedAccountInput = async (
  context: AccountInputPhaseContext,
  result: Extract<Awaited<ReturnType<typeof applyAccountInput>>, { disposition: 'rejected' }>,
): Promise<AccountConsensusOutcome> => {
  const { state, input } = context;
  if ((result.committedFrames?.length ?? 0) > 0 || result.pendingFrameWithdrawn) {
    // The event is part of the signed frame, and each engine words a bad signature its own way.
    addMessage(state, '❌ Rejected bundled account frame');
    accountHandlerLog.warn('frame.bundled_rejected', { from: shortId(input.fromEntityId), error: accountInputFailureMessage(result) });
    if (result.rejection.kind === 'input') countOp(`account.input.rejected.${result.rejection.code}`);
    return finishCommittedAccountInput(context, result);
  }
  throw refusedAccountInput(input.fromEntityId, result);
};

export const finishAccountConsensusInput = async (
  context: AccountInputPhaseContext,
  result: Awaited<ReturnType<typeof applyAccountInput>>,
): Promise<AccountConsensusOutcome> => {
  if (result.ok) return finishCommittedAccountInput(context, result);
  if (isAccountInputDispute(result)) return finishDisputedAccountInput(context, result);
  if (result.disposition === 'rejected') return finishRejectedAccountInput(context, result);
  return assertNeverAccountResult(result);
};

export const prepareAccountConsensusRun = (
  context: AccountInputPhaseContext,
): PreparedAccountConsensusRun => {
  const { env, state, input, account, options } = context;
  const incomingAck = accountInputAck(input);
  const incomingProposal = accountInputProposal(input);
  const preState = env.accountAuthorityEntityStage?.peekInboundPreState?.(input.fromEntityId, input);
  const preHeight = preState?.currentHeight ?? account.currentHeight;
  const preLocks = preState?.locks ?? account.state.locks;
  const preRejectError = getInboundAccountProposalPreRejectError(
    state,
    account,
    input,
    preLocks,
    preHeight,
    options?.bookIntentSlot,
  );
  if (preRejectError) throw new AccountFrameRejectionError(preRejectError);
  // Outside an Entity frame the input stands alone and is judged on the state it meets.
  const refusalReason = (options?.refusedFrames ?? refusedAccountFrames(state, [input])).get(input);
  const hasConsensusInput =
    Boolean(incomingAck) ||
    Boolean(incomingProposal) ||
    input.kind === 'dispute' ||
    input.kind === 'board_hanko_refresh';
  if (!hasConsensusInput) {
    rejectEmptyAccountInput(context);
  }

  accountHandlerLog.debug('frame.process', {
    from: shortId(input.fromEntityId),
    pending: account.pendingFrame?.height ?? null,
  });
  const certifiedBoard = resolveObserverCertifiedBoardRecord(
    state,
    getCertifiedBoardNodeStore(env),
    input.fromEntityId,
  );
  return {
    securityContext: {
      entityTimestamp: state.timestamp,
      finalizedJHeight: state.lastFinalizedJHeight ?? 0,
      owningEntityIsHub: Boolean(state.hubRebalanceConfig),
      ...(options?.entityFrameStartAccounts !== undefined
        ? {
            entityFrameStartAccountHeight: options.entityFrameStartAccounts.get(context.counterpartyId)?.currentHeight ?? 0,
            entityFrameStartLastAckHeight:
              options.entityFrameStartAccounts.get(context.counterpartyId)?.lastOutboundAckFrame?.height ?? 0,
          }
        : {}),
      ...(state.config.jurisdiction?.chainId !== undefined
        ? { chainId: state.config.jurisdiction.chainId }
        : {}),
      ...(refusalReason === undefined ? {} : { refusalReason }),
      verifyHanko: (hanko, hash, expectedEntityId, authority) =>
      verifyHankoForHash(hanko, hash, expectedEntityId, env, {
        ...authority,
        observerState: state,
      }),
      ...(certifiedBoard
        ? {
            counterpartyCertifiedBoard: {
              boardHash: certifiedBoard.boardHash,
              boardEpoch: certifiedBoard.boardEpoch,
            },
          }
        : {}),
    },
  };
};
