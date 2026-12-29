import { hasQueuedWork } from '../../account/consensus/held-forward';
import { lendingMaximumAmount } from '../../protocol/dispute/lending-covenant';
import type { AccountTx } from '../../types/account';
import type { EntityState } from '../../entity/types';
import type { LendingSavings } from '../../types/finance/lending';
import type { AccountTxTarget } from '../../entity/tx/handlers/account/orderbook/queue';
import { getAccountOutCapacity, lendingPositionCloseAmount, demandSavingsClaim } from './state';

const order = (position: LendingSavings): number => {
  if (position.closeOrder === undefined) throw new Error(`LENDING_WITHDRAWAL_ORDER_MISSING:${position.positionId}`);
  return position.closeOrder;
};

/** Run after all inbound Accounts and Entity books, before outbound proposals.
 * Order strictly by withdrawal request admission (closeOrder) so older deposits
 * cannot retroactively jump ahead of earlier queued requests. One payout per
 * idle Account avoids reserving capacity twice; a blocked larger withdrawal on
 * the same lane never prevents a smaller independently payable withdrawal.
 */
export const collectLendingWithdrawals = (
  state: EntityState,
  stagedAccountTxs?: (accountId: string) => readonly AccountTx[],
): AccountTxTarget[] => {
  const pending = [...(state.lending?.savings.values() ?? [])].filter(position => position.status === 'queued');
  pending.sort((a, b) => order(a) - order(b));
  const seen = new Set<string>();
  const outputs: AccountTxTarget[] = [];
  for (const position of pending) {
    const accountId = position.lenderEntityId;
    if (seen.has(accountId)) continue;
    const account = state.accounts.get(accountId);
    if (!account) throw new Error(`LENDING_WITHDRAWAL_ACCOUNT_MISSING:${position.positionId}`);
    if (account.status !== 'active' || account.pendingFrame || hasQueuedWork(account, stagedAccountTxs?.(accountId))) continue;
    const effectiveNow = Math.max(state.timestamp, account.currentFrame?.timestamp ?? 0);
    const amount = lendingPositionCloseAmount(position, effectiveNow, account.state);
    if (getAccountOutCapacity(account.state, state.entityId, position.tokenId) < amount) continue;
    seen.add(accountId);
    outputs.push({
      accountId,
      tx: {
        type: 'lending_close_payout',
        data: {
          positionId: position.positionId,
          hubEntityId: state.entityId,
          lenderEntityId: accountId,
          tokenId: position.tokenId,
          // Maximum debit; Account settlement pays only the earned-time quote.
          amount: position.termId === 'demand' ? lendingMaximumAmount(demandSavingsClaim(position, account.state)) : amount,
        },
      },
    });
  }
  return outputs;
};
