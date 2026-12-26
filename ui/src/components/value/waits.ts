import { useEffect, useState } from 'react';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { useChainRead } from '../../runtime/hooks';
import { formatMoment } from '../../runtime/format';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountView, EntityCore } from '../../runtime/views';
import { awaitedEnd, disputeProgress } from '../account/dispute-progress';
import { tokenMoney } from '../home/money';
import { usdWeight } from '../rcpan/position';

/** Something that has not happened yet, read from the state of the Runtime. When the state has none, nothing moves. */
export type Wait = {
  /** The part of the bar that it is about. */
  part: 'all' | 'secured' | 'risk' | 'owe';
  /** How much of that part, in units of the bar. */
  amount: bigint;
  /** Absent when the wait is of the whole Account. */
  tokenId?: number;
  /** What is awaited, from whom and how long. */
  text: string;
  /** It has taken longer than it ever should, so the bar stands still and the words say so. */
  still: boolean;
};

/** A hub locks the money within minutes or gives the fee back, by default after ten. */
const COLLATERAL_USUAL_MS = 10 * 60_000;

/** Collateral that one side asked the other to lock, until the network has it and both sides have signed that. */
function collateralWaits({ doc: { state }, isLeft, label }: AccountView, now: number, catalog: readonly TokenCatalogEntry[]): Wait[] {
  return [...state.requestedRebalance].flatMap(([tokenId, amount]): Wait[] => {
    const request = state.requestedRebalanceFeeState.get(tokenId);
    // A request whose fee is on its way back gets no collateral.
    if (!request || request.refund || amount <= 0n) return [];
    const sum = `${tokenMoney(tokenId, catalog)(amount)} ${getTokenMeta(tokenId, catalog).symbol}`;
    const since = formatMoment(request.requestedAt, now);
    const own = request.requestedByLeft === isLeft;
    const still = now - request.requestedAt > COLLATERAL_USUAL_MS;
    return [{
      part: own ? 'risk' : 'owe', tokenId, still, amount: amount * usdWeight(tokenId, catalog),
      text: still ? `Not collateral yet: ${sum}. ${own ? `${label} has` : 'You have'} not locked it since ${since}.`
        : `Becoming collateral: ${sum}. Waiting for ${own ? label : 'you to lock it'} since ${since}.`,
    }];
  });
}

/** Everything that an Account waits for. A dispute stops all the rest, so it stands alone. */
export function accountWaits(
  account: AccountView, core: EntityCore | null | undefined, catalog: readonly TokenCatalogEntry[], now: number, awaited: Parameters<typeof disputeProgress>[3],
): Wait[] {
  if (account.dispute === 'closed') return [];
  const dispute = disputeProgress(account, core, now, awaited);
  return dispute === null ? collateralWaits(account, now, catalog) : [{ part: 'all', amount: 0n, text: dispute, still: false }];
}

/** How often the time that is left is counted again. The clock changes only words and the end of a usual time. */
const TICK_MS = 15_000;

export function useAccountWaits(account: AccountView, entityId: string, core: EntityCore | null | undefined, catalog: readonly TokenCatalogEntry[]): Wait[] {
  const gas = useChainRead<JGasCheck>('j-gas', account.dispute === 'active' ? entityId : null).data;
  const [, tick] = useState(0);
  const waits = accountWaits(account, core, catalog, Date.now(), awaitedEnd(gas, account));
  const running = waits.length > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick(count => count + 1), TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  return waits;
}

/** What one token of the Account shows. The words about the whole Account stand once, in its own row. */
export const tokenWaits = (waits: readonly Wait[], tokenId: number, whole: boolean): Wait[] =>
  waits.filter(wait => wait.part === 'all' || wait.tokenId === tokenId).map(wait => (wait.part === 'all' && !whole ? { ...wait, text: '' } : wait));
