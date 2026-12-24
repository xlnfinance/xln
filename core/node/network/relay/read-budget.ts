/**
 * What a gossip read may cost the relay in one minute. The unit is one returned profile:
 * its wire form takes about 0.01 ms and 1.3 kB, so a price is a share of one core.
 */

import type { GossipProfileBatchRequest } from '../p2p/gossip/profile-batch';
import type { RelayStore } from './store';

const WINDOW_MS = 60_000;

/** A first read of a full directory (50,000 profiles) and the polls after it fit into one window: 0.6 s of a core. */
export const GOSSIP_READS_PER_SOCKET = 60_000;

/**
 * Many wallets can share one address and a reconnect brings a new socket, so the address holds four
 * full first reads, 2.4 s of a core. Wallets read the hubs only: 256 of them, the socket limit of an
 * address, that poll every two seconds spend 256 * 30 * 20 = 153,600.
 */
const GOSSIP_READS_PER_ADDRESS = 4 * GOSSIP_READS_PER_SOCKET;

/** The least a request costs: to find the cursor in a full directory. */
const WALK_PRICE = 20;
/** Profiles behind the cursor that are looked at, returned or not, for the price of one that is returned. */
const LOOKED_AT_PER_UNIT = 500;
/**
 * Searching the full directory for a prefix, a route or the newest profiles; 50 of them a minute.
 * It does not cover the route graph, which the first route after an announcement builds anew:
 * 2 ms at 1,000 profiles, 0.2 s at 50,000.
 */
const SCAN_PRICE = 1_200;

/** Known before any work is done, so that a spent budget is refused for free. */
export const gossipReadFloor = (
  request: GossipProfileBatchRequest,
  { gossipSeq, gossipProfiles }: Pick<RelayStore, 'gossipSeq' | 'gossipProfiles'>,
): number => {
  const { ids, routeTo, prefix, set } = request;
  // Empty ids, or ids next to a set, sort the whole directory by age.
  if (routeTo || prefix !== undefined || (ids && (ids.length === 0 || set))) return SCAN_PRICE;
  if (ids) return Math.max(WALK_PRICE, ids.length);
  const unread = Math.min(gossipProfiles.size, Math.max(0, gossipSeq - (request.sinceSeq ?? 0)));
  return WALK_PRICE + Math.floor(unread / LOOKED_AT_PER_UNIT);
};

export type ReadBudget = Readonly<{
  admits: (floor: number, now: number) => boolean;
  /** The size of an answer is known only afterwards: the last one may overdraw, by at most one page. */
  charge: (price: number, now: number) => void;
}>;

/** One window for all keys: at its end every key is forgotten, so the map holds one minute of callers. */
export const createReadBudgets = (limit: number) => {
  let startedAt = 0;
  const spent = new Map<string, number>();
  const read = (key: string, now: number): number => {
    if (now - startedAt >= WINDOW_MS) {
      startedAt = now;
      spent.clear();
    }
    return spent.get(key) ?? 0;
  };
  return (key: string): ReadBudget => ({
    admits: (floor, now) => read(key, now) + floor <= limit,
    charge: (price, now) => { spent.set(key, read(key, now) + price); },
  });
};

export const createAddressReadBudgets = () => createReadBudgets(GOSSIP_READS_PER_ADDRESS);
