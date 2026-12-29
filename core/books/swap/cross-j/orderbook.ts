import type { EntityState } from '../../../entity/types';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { RuntimeOverlayRecord } from '../../../types/account';
import { type OrderbookExtState } from '..';
import { removeBookOrderByIdWithPair } from '.';
import { createStructuredLogger, shortOrder } from '../../../support/logger';
import { normalizeEntityRef } from '../../../support/boundary-guards';
import { swapKey } from '../swap-execution';

type CommittedSwapCancel = Readonly<{ offerId: string; accountId: string }>;

const crossJBookLog = createStructuredLogger('crossj.orderbook');

export { normalizeEntityRef };

export const deterministicEntityTimestamp = (state: EntityState, env?: EntityRuntimeContext): number =>
  Number(state.timestamp || env?.state.timestamp || 0);

export const applyCommittedSwapCancelsToOrderbook = (
  state: EntityState,
  cancels: readonly CommittedSwapCancel[],
  storageChanges: RuntimeOverlayRecord[] = [],
): string[] => {
  if (cancels.length === 0) return [];
  const ext = state.orderbookExt as OrderbookExtState | undefined;
  if (!ext) return [];
  const touchedPairs = new Set<string>();
  crossJBookLog.debug('committed_cancel.apply', { count: cancels.length });
  for (const { accountId, offerId } of cancels) {
    const namespacedOrderId = swapKey(normalizeEntityRef(accountId), offerId);
    const pairId = removeBookOrderByIdWithPair(state, namespacedOrderId, storageChanges);
    if (pairId) {
      touchedPairs.add(pairId);
      crossJBookLog.trace('committed_cancel.removed', { order: shortOrder(offerId) });
    }
  }
  return Array.from(touchedPairs).sort();
};

export const findAccountByCounterparty = (state: EntityState | null | undefined, counterpartyId: string) => {
  if (!state?.accounts) return null;
  const target = normalizeEntityRef(counterpartyId);
  return state.accounts.get(target) ?? null;
};
