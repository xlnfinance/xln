import { toQuantity } from 'ethers';
import { mapConcurrent } from '../rpc-utils';
import { jurisdictionHeaderHash } from '../rpc/state-anchor/rpc-header-hash';

/** Heights that are remembered: every multiple of this, so a long walk costs one hash per 64 blocks. */
export const ANCESTOR_STEP = 64;
/** Headers read for one request. A longer walk goes on with the next request. */
const HEADERS_PER_CALL = 1_024;

/** Height to block hash. Every entry is an ancestor of a block that the local entity has finalized. */
export type ProvenAncestors = Map<number, string>;

/**
 * Proves the hash of an older block by the parent hashes that lead down to it from a proven one. Every header is hashed
 * again here, so the node that serves them can only be slow or silent, never lie.
 * Returns null while the walk has not arrived yet. `target` is a multiple of ANCESTOR_STEP.
 */
export const proveAncestor = async (
  send: (method: string, params: unknown[]) => Promise<unknown>,
  proven: ProvenAncestors,
  target: number,
  chainId: number,
): Promise<string | null> => {
  let height = Math.min(...[...proven.keys()].filter(known => known >= target));
  let hash = proven.get(height);
  if (hash === undefined) throw new Error(`J_ANCESTOR_START_MISSING:${target}`);
  for (let read = 0; height > target && read < HEADERS_PER_CALL;) {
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
    read += heights.length;
    height = bottom;
    proven.set(height, hash);
  }
  return height === target ? hash : null;
};
