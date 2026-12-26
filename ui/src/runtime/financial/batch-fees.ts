import { asTokenDecimals } from '@xln/core/account/tx/units';
import type { JFeeQuote } from '@xln/core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import { formatAmount } from '../format';

/** Payer approval is committed before the wallet can ask for a replacement. */
export async function requestBatchSpeedUp(options: {
  adapter: Pick<RuntimeAdapter, 'control'>;
  entityId: string;
  signerId: string;
  quote: JFeeQuote;
  /** The most that this can cost, in the coin of the network. */
  cost: string;
  confirm: (message: string) => boolean;
  rebroadcast: (gasBumpBps: number) => Promise<unknown>;
}): Promise<boolean> {
  const { adapter, entityId, signerId, quote, cost, confirm, rebroadcast } = options;
  const ceiling = formatAmount(BigInt(quote.ceilingWei), asTokenDecimals(9), 9);
  if (
    !confirm(
      `Allow a higher Jurisdiction fee, so that this transaction is taken sooner? It can cost up to ${cost}: at most ${ceiling} gwei for each unit of gas, both as maximum fee and as priority fee. You pay only what the Jurisdiction takes.`,
    )
  )
    return false;
  await adapter.control({
    type: 'authorize-evm-fees',
    entityId,
    signerId,
    attemptId: quote.attemptId,
    transactionHash: quote.transactionHash,
    ceilingWei: quote.ceilingWei,
  });
  await rebroadcast(1250);
  return true;
}
