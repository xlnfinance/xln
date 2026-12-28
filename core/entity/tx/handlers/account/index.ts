import { AccountFrameRejectionError } from '../../../account/refused-input';
import type { AccountInput } from '../../../../types/account';
import type { EntityState } from '../../../types';
import { addMessage } from '../../../frame-events';
import { createStructuredLogger, shortId } from '../../../../support/logger';
import { accountInputAck, accountInputProposal, accountInputReferenceHeight } from '../../../../account/consensus/flush';
import type { EntityTxExecutionOptions, EntityTxHandler } from '../../apply';
import { getPerfMs } from '../../../../support/time';
import { AccountInputEvidenceError } from '../../../../account/input/input-rejection';
import { evidenceRejection, resolveInboundAccount } from './inbound-account';
import { rejectFrozenAccountInput } from './frozen-input';
import { acceptsInboundAccountInput } from '../../../../account/consensus/dispute/policy';
import type { AccountInputContext, AccountInputFlushWork } from './committed-input';
import { accountInputSecurityContext, finishAccountConsensusInput } from './input-phases';
import { applyAccountInput } from '../../../../account/consensus';
import { safeStringify } from '../../../../protocol/serialization';
import { cumulativeMarksToPhases } from '../../../../support/performance/profile';
import { countOp } from '../../../../support/performance/op-counters';
import { traceAccountApplyHop } from '../../../../support/performance/account-delivery-trace';
import { normalizeEntityRef } from '../../account-key';

export { frozenAccountInputLogLevel } from './frozen-input';
export type { AccountTxTarget } from './orderbook/queue';
export {
  processOrderbookCancels,
  routeRemoteCrossJurisdictionBookCancels,
} from './orderbook/cancels';
export { processOrderbookSwaps } from './orderbook';
export type {
  SwapCancelEvent,
  SwapCancelRequestEvent,
  SwapOfferEvent,
} from './orderbook/offers';
export { applyCommittedAccountFrameFollowups } from './committed-frame-followups';

const accountHandlerLog = createStructuredLogger('account.handler');
type InboundAccount = ReturnType<typeof resolveInboundAccount>;
type AuthorityScope = EntityTxExecutionOptions['accountConsensusContext']['accountAuthorityExecutionScope'];

const resolvePreparedInboundAccount = (state: EntityState, input: AccountInput, authority: AuthorityScope): InboundAccount => {
  try {
    const genesis = authority?.preparedInboundGenesis?.(input.fromEntityId, input);
    if (genesis) return { account: genesis, counterpartyId: normalizeEntityRef(input.fromEntityId), createdAccount: true };
    return resolveInboundAccount(
      state, input, authority?.hasPreparedAccountInput?.(input.fromEntityId, input) === true,
    );
  } catch (error) {
    if (!(error instanceof AccountInputEvidenceError)) throw error;
    accountHandlerLog.debug('input.evidence_rejected', {
      code: error.code,
      from: shortId(input.fromEntityId),
      error: error.message,
      dump: safeStringify({
        input,
        entityId: state.entityId,
        entityHeight: state.height,
        rejection: { code: error.code, message: error.message },
      }),
    });
    addMessage(state, `❌ Rejected account input: ${error.message}`);
    countOp(`account.input.rejected.${error.code}`);
    throw evidenceRejection(error);
  }
};

const judgeAccountInput = async (
  context: AccountInputContext,
  mark: (phase: string) => void,
): Promise<AccountInputFlushWork | undefined> => {
  const { state, input, account, counterpartyId, options: { accountConsensusContext } } = context;
  // In cutover mode the Account worker already decided against frame-start state
  // which inbound frames it prepared. Throwing untyped Error here halts the Hub;
  // evicting with AccountFrameRejectionError lets the peer cleanly retry.
  const authority = accountConsensusContext.accountAuthorityExecutionScope;
  const isPrepared = authority?.hasPreparedAccountInput?.(input.fromEntityId, input) === true;
  const isFrozen = rejectFrozenAccountInput(state, account, input, counterpartyId);
  if (isFrozen && !isPrepared) return undefined;
  if (isFrozen || (authority !== undefined && !isPrepared)) {
    authority?.refuseStatusChange?.(input, (accountId, laterInput) => {
      const found = state.accounts.get(accountId);
      return found && acceptsInboundAccountInput(found, laterInput);
    });
    const code = isFrozen ? 'ACCOUNT_AUTHORITY_PREPARED_INPUT_FROZEN' : 'ACCOUNT_AUTHORITY_INBOUND_NOT_PREPARED';
    throw new AccountFrameRejectionError(`${code}:${counterpartyId}`);
  }
  const security = accountInputSecurityContext(context);
  mark('preConsensus');
  const result = await applyAccountInput(accountConsensusContext, account, input, security);
  mark('consensus');
  const flush = await finishAccountConsensusInput(context, result);
  mark('finalize');
  return flush;
};

const isInputProfileOn = (): boolean => typeof process !== 'undefined' && (
  process.env?.['XLN_ACCOUNT_INPUT_PROFILE'] === '1' || process.env?.['XLN_RUNTIME_PROCESS_PROFILE'] === '1'
);
const slowInputMs = (): number => {
  const configured = Number(typeof process !== 'undefined' ? process.env?.['XLN_ACCOUNT_INPUT_SLOW_MS'] || 250 : 250);
  return configured >= 0 ? configured : 250;
};

/** Tells the delivery trace when this input was applied, and logs it when it was slow. */
const traceAccountInput = (state: EntityState, input: AccountInput) => {
  const startedAt = getPerfMs();
  const sinceStart = (): number => Math.round((getPerfMs() - startedAt) * 1_000) / 1_000;
  const marks: Record<string, number> = {};
  const { entityId, height: entityHeight } = state;
  traceAccountApplyHop('account-apply-start', input, { entityId, entityHeight });
  const mark = (phase: string): void => { marks[phase] = sinceStart(); };
  const finish = (outcome: string): void => {
    traceAccountApplyHop('account-apply-done', input, { entityId, entityHeight: state.height, outcome });
    const elapsedMs = sinceStart();
    if (!isInputProfileOn() && elapsedMs < slowInputMs()) return;
    accountHandlerLog.info('input.profile', {
      entity: shortId(entityId, 8),
      counterparty: shortId(input.fromEntityId, 8),
      kind: input.kind,
      height: accountInputReferenceHeight(input) ?? null,
      proposalTxs: accountInputProposal(input)?.frame.accountTxs.length ?? 0,
      outcome,
      elapsedMs,
      phases: cumulativeMarksToPhases(marks, elapsedMs),
    });
  };
  return { mark, finish };
};

export const handleAccountInputEntityTx: EntityTxHandler<'accountInput'> = async (state, { data: input }, env, options) => {
  const { fromEntityId } = input;
  accountHandlerLog.debug('input.apply', {
    // 12 chars: at 1000+ concurrent accounts, the default 4-char shortId
    // collides often enough (birthday paradox over a 65536 namespace) to
    // make this log useless for tracing one specific stuck account.
    from: shortId(fromEntityId, 12),
    to: shortId(input.toEntityId, 12),
    height: accountInputReferenceHeight(input),
    frame: Boolean(accountInputProposal(input)),
    prevHanko: Boolean(accountInputAck(input)),
  });
  const trace = traceAccountInput(state, input);
  let outcome = 'threw';
  try {
    const authority = options.accountConsensusContext.accountAuthorityExecutionScope;
    const effects: AccountInputContext['effects'] = {
      outputs: [],
      accountTxs: [],
      swapOffersCreated: [],
      swapCancelRequests: [],
      swapOffersCancelled: [],
      candidateEffects: [],
      hashesToSign: [],
    };
    const resolved = resolvePreparedInboundAccount(state, input, authority);
    trace.mark('accountResolve');
    const flush = await judgeAccountInput({ env, state, input, ...resolved, effects, options }, trace.mark);
    outcome = 'returned';
    const { refusal, hashesToSign, ...followups } = effects;
    if (refusal) followups.outputs.push({
      entityId: refusal.toEntityId, entityTxs: [{ type: 'accountInput', data: refusal }],
    });
    return {
      newState: state,
      ...followups,
      // Rejected unknown-peer genesis never created an Account. Marking it dirty
      // made Hanko attachment look up a missing leaf and halt the next honest frame.
      accountChanges: state.accounts.has(fromEntityId) ? [fromEntityId] : [],
      ...(flush ? { accountInputWorks: [{ accountId: fromEntityId, ...flush }] } : {}),
      ...(hashesToSign.length > 0 ? { hashesToSign } : {}),
    };
  } finally {
    trace.finish(outcome);
  }
};
