import { assertCanonicalSettlementWorkspace, hasPendingSettlementTransition } from '../../../account/tx/handlers/settlement/transition';
import { isBatchEmpty } from '../../../jurisdiction/machine/batch';
import type { EntityTx, PendingSettlementContinuation } from '../../../types/entity-tx';
import type { EntityState } from '../../types';
import { getAccountPerspective } from '../../../account/state/perspective';
import { compareStableText } from '../../../protocol/serialization';
import { chainRefusesSettlement } from '../../tx/dispute-finalize-guards';

export type SettlementContinuationDisposition =
  | { kind: 'none' }
  | { kind: 'wait'; counterpartyId: string }
  | { kind: 'discard'; counterpartyId: string; reason: 'workspace_missing' | 'workspace_changed' | 'already_submitted' }
  | { kind: 'execute'; counterpartyId: string; txs: EntityTx[] };

const continuationActionToTx = (
  action: PendingSettlementContinuation['actions'][number],
): EntityTx => {
  if (action.type === 'r2r') {
    return {
      type: 'r2r',
      data: {
        toEntityId: action.toEntityId,
        tokenId: action.tokenId,
        amount: action.amount,
      },
    };
  }
  if (action.type === 'r2e') {
    return {
      type: 'r2e',
      data: {
        receivingEntity: action.receivingEntity,
        tokenId: action.tokenId,
        amount: action.amount,
      },
    };
  }
  return {
    type: 'r2c',
    data: {
      counterpartyId: action.counterpartyId,
      ...(action.receivingEntityId ? { receivingEntityId: action.receivingEntityId } : {}),
      tokenId: action.tokenId,
      amount: action.amount,
    },
  };
};

/**
 * Visit each actionable continuation once, stopping at the first successful execution.
 * A failed dependent move leaves its intent in place and gives the next Account a turn.
 *
 * The continuation is signed Entity State, not a retry queue. Waiting is
 * therefore passive: a committed Account input or J event wakes the Entity.
 * We never poll and never consult wall-clock time.
 */
export function* settlementContinuationSteps(
  state: EntityState,
  hasQueuedTransition?: (counterpartyId: string) => boolean,
): Generator<
  Extract<SettlementContinuationDisposition, { kind: 'execute' | 'discard' }>,
  Extract<SettlementContinuationDisposition, { kind: 'none' | 'wait' }>
> {
  const entries = [...(state.settlementContinuations?.entries() ?? [])]
    .sort(([left], [right]) => compareStableText(left, right));
  if (entries.length === 0) return { kind: 'none' };
  // A recovered batch leaves first and spends reserve that this simulation cannot see.
  const jBatchBusy = Boolean(
    state.jBatchState?.sentBatch ||
    state.jBatchState?.recoveryBatches?.length ||
    (state.jBatchState && !isBatchEmpty(state.jBatchState.batch)),
  );
  let firstWaiting: string | undefined;
  // Scan in deterministic counterparty order so one offline peer waiting for a
  // bilateral signature never head-of-line blocks independent ready withdrawals.
  for (const [counterpartyId, continuation] of entries) {
    const account = state.accounts.get(counterpartyId);
    if (!account) {
      throw new Error(`SETTLEMENT_CONTINUATION_ACCOUNT_MISSING:${counterpartyId}`);
    }
    // Stage 2 queues locally authorized transitions; stage 3 admits/proposes
    // them. Until then the Account leaf still has its pre-admission state.
    // A missing workspace here must not discard the signed withdrawal intent.
    if (hasQueuedTransition?.(counterpartyId) || hasPendingSettlementTransition(account)) {
      firstWaiting ??= counterpartyId;
      continue;
    }
    const workspace = account.state.settlementWorkspace;
    if (!workspace) {
      yield { kind: 'discard', counterpartyId, reason: 'workspace_missing' };
      continue;
    }
    const workspaceHash = assertCanonicalSettlementWorkspace(account.state, workspace);
    if (workspaceHash !== continuation.workspaceHash) {
      yield { kind: 'discard', counterpartyId, reason: 'workspace_changed' };
      continue;
    }
    if (workspace.status === 'submitted') {
      yield { kind: 'discard', counterpartyId, reason: 'already_submitted' };
      continue;
    }
    if (workspace.status !== 'ready_to_submit') {
      firstWaiting ??= counterpartyId;
      continue;
    }
    if (workspace.executorIsLeft !== getAccountPerspective(account.state, state.entityId).iAmLeft) {
      throw new Error(`SETTLEMENT_CONTINUATION_EXECUTOR_MISMATCH:${counterpartyId}`);
    }
    // A signed workspace without its nonce is damaged; `settle_execute` stops over it.
    const refused = workspace.nonceAtSign !== undefined && chainRefusesSettlement(
      state, counterpartyId, workspace.nonceAtSign, continuation.actions.find(action => action.type === 'r2c'),
    );
    if (jBatchBusy || refused) {
      firstWaiting ??= counterpartyId;
      continue;
    }
    yield {
      kind: 'execute',
      counterpartyId,
      txs: [
        {
          type: 'settle_execute',
          data: {
            counterpartyEntityId: counterpartyId,
            ...(continuation.actions.length > 0 ? { disableC2RShortcut: true } : {}),
          },
        },
        ...continuation.actions.map(continuationActionToTx),
        ...(continuation.broadcast ? [{ type: 'j_broadcast' as const, data: {} }] : []),
      ],
    };
  }
  return firstWaiting ? { kind: 'wait', counterpartyId: firstWaiting } : { kind: 'none' };
}

export const selectSettlementContinuation = (
  state: EntityState,
  hasQueuedTransition?: (counterpartyId: string) => boolean,
): SettlementContinuationDisposition => settlementContinuationSteps(state, hasQueuedTransition).next().value;

export const hasActionableSettlementContinuation = (state: EntityState): boolean => {
  const disposition = selectSettlementContinuation(state);
  return disposition.kind === 'execute' || disposition.kind === 'discard';
};
