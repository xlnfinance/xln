/**
 * An answer that the tower cannot pay for protects nobody. So it asks on the clock what its signer holds on every
 * chain it protects, and how many answers that pays for at the present price.
 */
import type { JsonRpcProvider } from 'ethers';

import { createXlnJsonRpcProvider } from '../../jurisdiction/adapter';
import { errorMessage } from '../../support/boundary-guards';
import { createStructuredLogger } from '../../support/logger';
import { createRepeatFilter } from '../../support/repeat-log';
import { answerGasLimit } from './action';
import { withWatchtowerRpcTimeout } from './submission-support';

const READ_INTERVAL_MS = 30_000;
const READ_TIMEOUT_MS = 10_000;
const FAILED_READS_UNTIL_RED = 3;
const log = createStructuredLogger('watchtower.fees');

/** Public state, so it names no endpoint: an RPC URL can hold a key. `answers` is null until the first good reading. */
export type ChainFees = { chainId: number; ok: boolean; answers: number | null; failedReads: number };

export type FeeWatch = { chains: () => ChainFees[]; close: () => void };

/** `<chain id>=<RPC URL>`, separated by commas. The error repeats no entry, for the same reason. */
export const parseFeeRpcs = (raw = ''): Map<number, string> => new Map(
  raw.split(',').map(entry => entry.trim()).filter(Boolean).map((entry): [number, string] => {
    const [, chainId, url] = /^([1-9]\d*)=(https?:\/\/\S+)$/.exec(entry) ?? [];
    if (!chainId || !url) throw new Error('WATCHTOWER_FEE_RPCS_INVALID');
    return [Number(chainId), url];
  }),
);

/** A node takes an answer only while the balance covers its whole gas limit at the price that the signer offers. */
const affordableAnswers = async (provider: JsonRpcProvider, chainId: number, signer: string): Promise<number> => {
  const balance = await provider.getBalance(signer);
  const { maxFeePerGas, gasPrice } = await provider.getFeeData();
  const price = maxFeePerGas ?? gasPrice;
  if (price === null) throw new Error('WATCHTOWER_FEE_PRICE_MISSING');
  // A free chain still needs an account that holds something.
  return Number(balance / (await answerGasLimit(chainId, provider, READ_TIMEOUT_MS) * (price || 1n)));
};

export const startFeeWatch = (
  signer: string,
  rpcs: ReadonlyMap<number, string>,
  intervalMs = READ_INTERVAL_MS,
): FeeWatch => {
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let closed = false;
  const watch = (chainId: number, rpcUrl: string): ChainFees => {
    const fees: ChainFees = { chainId, ok: false, answers: null, failedReads: 0 };
    const provider = createXlnJsonRpcProvider(rpcUrl, chainId);
    const repeats = createRepeatFilter();
    const read = async (): Promise<void> => {
      try {
        const answers = await withWatchtowerRpcTimeout(
          affordableAnswers(provider, chainId, signer), 'WATCHTOWER_FEES', READ_TIMEOUT_MS,
        );
        Object.assign(fees, { ok: answers >= 1, answers, failedReads: 0 });
        const repeated = fees.ok ? null : repeats.next('fees', 'below_one_answer');
        if (fees.ok) repeats.clear('fees');
        if (repeated !== null) log.error('fees.below_one_answer', { chainId, repeated });
      } catch (error) {
        fees.failedReads += 1;
        if (fees.failedReads >= FAILED_READS_UNTIL_RED) fees.ok = false;
        // Ethers repeats the endpoint in its long message only.
        const { shortMessage } = error as { shortMessage?: string };
        const reason = shortMessage ?? errorMessage(error);
        const repeated = repeats.next('fees', reason);
        if (repeated !== null) log.warn('fees.read_failed', { chainId, failedReads: fees.failedReads, repeated, error: reason });
      }
      if (closed) return;
      const timer = setTimeout(() => void read(), intervalMs);
      timer.unref?.();
      timers.set(chainId, timer);
    };
    void read();
    return fees;
  };
  const chains = Array.from(rpcs, ([chainId, rpcUrl]) => watch(chainId, rpcUrl));
  return {
    chains: () => chains.map(fees => ({ ...fees })),
    close: () => {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
};
