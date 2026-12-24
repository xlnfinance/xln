import { toQuantity } from 'ethers';
import { mapConcurrent } from '../rpc-utils';
import { jurisdictionHeaderHash } from '../rpc/state-anchor/rpc-header-hash';

/** Hashes are remembered at multiples of this, so a page always finds an anchor within the 256 blocks of a proof. */
export const ANCESTOR_STEP = 64;
/** Above the lowest 65,536 blocks one hash in 65,536 blocks is enough to go on from. */
const FAR_STEP = 65_536;
const FAR_STOPS = 1_024;
/** Headers read for one request. A longer walk goes on with the next request. */
const HEADERS_PER_CALL = 1_024;

type Send = (method: string, params: unknown[]) => Promise<unknown>;
export type ProvenBlock = Readonly<{ height: number; blockHash: string }>;
/** Hashes by height. Each of them is `tip` itself or was reached from it by parent hashes. */
type Descent = { tip: ProvenBlock; stops: Map<number, string> };

const startDescent = (tip: ProvenBlock): Descent => ({ tip, stops: new Map([[tip.height, tip.blockHash]]) });
const sameBlock = (a: ProvenBlock, b: ProvenBlock): boolean => a.height === b.height && a.blockHash === b.blockHash;
const isMismatch = (error: unknown): boolean =>
  error instanceof Error && error.message.startsWith('J_ANCESTOR_HEADER_MISMATCH');

/**
 * Goes down to `target` from the nearest remembered block above it. Every header is hashed again here, so the node that
 * serves them can only be slow or silent, never lie. Returns null when the budget of this request is used up.
 */
const descend = async (
  send: Send,
  { stops }: Descent,
  target: number,
  chainId: number,
  budget: { headers: number },
): Promise<string | null> => {
  let height = Infinity;
  for (const known of stops.keys()) if (known >= target && known < height) height = known;
  let hash = stops.get(height);
  if (hash === undefined) throw new Error(`J_ANCESTOR_START_MISSING:${target}`);
  while (height > target && budget.headers > 0) {
    const bottom = Math.max(target, (Math.ceil(height / ANCESTOR_STEP) - 1) * ANCESTOR_STEP);
    const heights = Array.from({ length: height - bottom }, (_, index) => height - index);
    const headers = await mapConcurrent(heights, 16, at => send('eth_getBlockByNumber', [toQuantity(at), false]));
    for (const [index, raw] of headers.entries()) {
      const header = raw as Record<string, unknown> | null;
      const at = height - index;
      if (!header) throw new Error(`J_ANCESTOR_HEADER_MISSING:${at}`);
      if (header['number'] !== toQuantity(at) || jurisdictionHeaderHash(header, chainId) !== hash) {
        throw new Error(`J_ANCESTOR_HEADER_MISMATCH:${at}`);
      }
      hash = String(header['parentHash']).toLowerCase();
    }
    budget.headers -= heights.length;
    height = bottom;
    stops.set(height, hash);
  }
  return height === target ? hash : null;
};

/** At most 1,024 near and 1,024 far hashes stay of one descent, however long the gap is. What is dropped is walked again later. */
const forget = ({ tip, stops }: Descent, from: number): void => {
  for (const height of stops.keys()) if (height < from) stops.delete(height);
  let lowest = Infinity;
  for (const height of stops.keys()) if (height < lowest) lowest = height;
  for (const height of stops.keys()) {
    const above = height - lowest;
    const kept = height % FAR_STEP === 0 ? above <= FAR_STEP * FAR_STOPS : above <= FAR_STEP;
    if (!kept && height !== tip.height) stops.delete(height);
  }
};

/**
 * Ancestors of the finalized tip of one Entity, remembered between requests.
 *
 * Invariant: every hash that an answer uses descends to it from the tip that is finalized NOW. A new tip is first linked
 * to the remembered one by parent hashes. If it does not descend from it, nothing that was remembered counts any more.
 *
 * The link to a tip is finished before a still newer one is looked at. So a tip that moves with every request costs its
 * own few blocks and never starts a long walk again.
 */
export const createAncestorWalk = () => {
  let known: Descent | null = null;
  let link: Descent | null = null;
  let turn: Promise<unknown> = Promise.resolve();

  const forgetAll = (): void => {
    known = null;
    link = null;
  };

  const follow = async (send: Send, tip: ProvenBlock, chainId: number, budget: { headers: number }) => {
    known ??= startDescent(tip);
    while (!sameBlock(known.tip, tip)) {
      if (!link) {
        if (tip.height <= known.tip.height) return (known = startDescent(tip));
        link = startDescent(tip);
      }
      const base = known.tip;
      const hash = await descend(send, link, base.height, chainId, budget);
      if (hash === null) {
        forget(link, 0);
        return null;
      }
      if (hash !== base.blockHash) {
        link = null;
        return (known = startDescent(tip));
      }
      for (const [height, stop] of known.stops) link.stops.set(height, stop);
      if (base.height % ANCESTOR_STEP !== 0) link.stops.delete(base.height);
      known = link;
      link = null;
    }
    return known;
  };

  const find = async (send: Send, tip: ProvenBlock, target: number, from: number, chainId: number) => {
    const budget = { headers: HEADERS_PER_CALL };
    try {
      const descent = await follow(send, tip, chainId, budget);
      if (!descent) return null;
      const hash = await descend(send, descent, target, chainId, budget);
      forget(descent, from);
      return hash;
    } catch (error) {
      // A node that is down or slow must not cost a long walk. A wrong hash means that its chain is another one.
      if (isMismatch(error)) forgetAll();
      throw error;
    }
  };

  return {
    /**
     * The hash of block `target`, a multiple of ANCESTOR_STEP, as an ancestor of `tip`. Null while the walk has not
     * arrived. Blocks below `from` are not asked for again. Requests take turns, because they share what is remembered.
     */
    prove: (send: Send, tip: ProvenBlock, target: number, from: number, chainId: number): Promise<string | null> => {
      const answer = turn.then(() => find(send, tip, target, from, chainId));
      turn = answer.catch(() => {});
      return answer;
    },
    /** Takes its turn too: a request that is under way still stands on what is remembered. */
    reset: (): void => {
      turn = turn.then(forgetAll);
    },
    remembered: (): number => (known?.stops.size ?? 0) + (link?.stops.size ?? 0),
  };
};

export type AncestorWalk = ReturnType<typeof createAncestorWalk>;
