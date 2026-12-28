import type { RuntimeAdapterReadQuery } from '@xln/core/node/api/runtime-adapter/types';
import { USER_ACTIVITY_TYPES, type Movement } from './movements';
import { UNKNOWN_MOVE_STATE } from './movement-batch';
import { usdOf } from './prices';

type Kind = { id: string; label: string; types: readonly string[]; direction?: Movement['direction']; technical?: true };

export const KINDS: readonly Kind[] = [
  { id: 'all', label: 'All', types: USER_ACTIVITY_TYPES },
  { id: 'payments', label: 'All payments', types: ['payment', 'htlc'] },
  { id: 'received', label: 'Payments received', types: ['payment', 'htlc'], direction: 'in' },
  { id: 'sent', label: 'Payments sent', types: ['payment', 'htlc'], direction: 'out' },
  { id: 'swaps', label: 'Swaps', types: ['swap'] },
  { id: 'cross-swaps', label: 'Swaps across Jurisdictions', types: ['cross_swap'] },
  { id: 'lending', label: 'Savings and loans', types: ['lending'] },
  { id: 'onchain', label: 'External on-chain', types: ['settlement', 'j_event', 'j_batch'] },
  // The orders with every trade, read from the books of the swaps and not from the movements.
  { id: 'orders', label: 'Swap orders and their trades', types: [] },
  // Batches, secrets, limits and other protocol records: they moved no money by themselves.
  { id: 'technical', label: 'Technical', types: USER_ACTIVITY_TYPES, technical: true },
];
export const TIMES = [
  { id: 'all', label: 'All time' }, { id: 'today', label: 'Today' }, { id: 'week', label: 'Last 7 days' }, { id: 'days30', label: 'Last 30 days' },
  { id: 'month', label: 'This month' }, { id: 'year', label: 'This year' }, { id: 'own', label: 'Own range' },
] as const;
export const STATES = [
  { id: 'all', label: 'All' }, { id: 'done', label: 'Done' }, { id: 'batch', label: 'Waits in J-batch' }, { id: 'open', label: 'Open' }, { id: 'failed', label: 'Failed' },
] as const;

export type ActivityFilters = {
  q: string; time: (typeof TIMES)[number]['id']; from: string; until: string; account: string; token: string;
  kind: string; state: (typeof STATES)[number]['id']; min: string; max: string;
};
export const NO_FILTERS: ActivityFilters = { q: '', time: 'all', from: '', until: '', account: '', token: '', kind: 'all', state: 'all', min: '', max: '' };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DOLLARS = /^\d{1,15}(\.\d{0,6})?$/;
const known = <T extends string>(list: ReadonlyArray<{ id: T }>, id: string | null): T | null => list.find(entry => entry.id === id)?.id ?? null;

/** The filters stand in the address, and an address can hold anything: what is not a filter is no filter. */
export function readFilters(params: URLSearchParams): ActivityFilters {
  const matching = (key: string, shape: RegExp): string => {
    const value = params.get(key) ?? '';
    return shape.test(value) ? value : '';
  };
  return {
    q: params.get('q') ?? '',
    time: known(TIMES, params.get('time')) ?? 'all',
    from: matching('from', DAY),
    until: matching('until', DAY),
    account: matching('account', /^0x[0-9a-f]{64}$/),
    token: matching('token', /^\d{1,9}$/),
    kind: known(KINDS, params.get('kind')) ?? 'all',
    state: known(STATES, params.get('state')) ?? 'all',
    min: matching('min', DOLLARS),
    max: matching('max', DOLLARS),
  };
}

/** Only what differs from the plain list goes into the address, so the plain list keeps the plain address. */
export function writeFilters(filters: ActivityFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of Object.keys(NO_FILTERS) as Array<keyof ActivityFilters>)
    if (filters[key] !== NO_FILTERS[key]) params.set(key, filters[key]);
  return params;
}

/** Days are those of the person: from the start of the first one to the end of the last one. */
export function timeRange({ time, from, until }: Pick<ActivityFilters, 'time' | 'from' | 'until'>, now: Date): Pick<RuntimeAdapterReadQuery, 'fromTimestamp' | 'toTimestamp'> {
  const start = (year: number, month: number, day: number) => ({ fromTimestamp: new Date(year, month, day).getTime() });
  const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
  switch (time) {
    case 'all': return {};
    case 'today': return start(year, month, day);
    case 'week': return start(year, month, day - 6);
    case 'days30': return start(year, month, day - 29);
    case 'month': return start(year, month, 1);
    case 'year': return start(year, 0, 1);
    case 'own': return {
      ...(from ? { fromTimestamp: new Date(`${from}T00:00:00`).getTime() } : {}),
      ...(until ? { toTimestamp: new Date(`${until}T23:59:59.999`).getTime() } : {}),
    };
  }
}

const stateOf = (movement: Movement): ActivityFilters['state'] | null =>
  movement.tone === 'neutral' && movement.state === UNKNOWN_MOVE_STATE ? null
    : movement.tone === 'failed' ? 'failed'
      : movement.kind === 'onchain' && movement.tone === 'pending' ? 'batch'
        // A placed order is a finished record of an order that still stands.
        : movement.tone === 'inflight' || movement.tone === 'pending' || movement.state === 'placed' ? 'open'
          : 'done';

/** The part of the filters that the stored history cannot answer by itself. */
export function matches(movement: Movement, filters: ActivityFilters): boolean {
  const kind = KINDS.find(entry => entry.id === filters.kind);
  if (movement.technical !== Boolean(kind?.technical)) return false;
  if (kind?.direction && movement.direction !== kind.direction) return false;
  if (filters.account && movement.counterpartyId !== filters.account && movement.viaId !== filters.account) return false;
  if (filters.token && String(movement.tokenId) !== filters.token && String(movement.quoteTokenId) !== filters.token) return false;
  if (filters.state !== 'all' && stateOf(movement) !== filters.state) return false;
  if (filters.min || filters.max) {
    // Without an amount there is nothing to compare, so such a record is not in any range.
    if (movement.amount === null || movement.tokenId === null) return false;
    const usd = Math.abs(usdOf(movement.tokenId, movement.amount));
    if ((filters.min && usd < Number(filters.min)) || (filters.max && usd > Number(filters.max))) return false;
  }
  return true;
}

export function dayTitle(timestamp: number, now: Date): string {
  const at = new Date(timestamp);
  if (at.toDateString() === now.toDateString()) return 'Today';
  if (at.toDateString() === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()) return 'Yesterday';
  return at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
