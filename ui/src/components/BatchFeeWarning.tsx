import type { JFeeQuote } from '@xln/core/node/api/public/runtime-module';
import type { ReadState } from '../runtime/hooks';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { formatAmount, formatMoment } from '../runtime/format';

export function BatchFeeWarning({ read }: { read: ReadState<JFeeQuote> }) {
  if (read.error) return <p role="alert">Fee estimate unavailable: {read.error}</p>;
  if (!read.data) return null;
  const quote = read.data;
  const fee = (value: string) => formatAmount(BigInt(value), asTokenDecimals(9), 9);
  return (
    <p role="alert" data-testid="batch-fee-warning">
      {quote.deadline === null ? null : quote.deadline > Date.now()
        ? `Your answer to the dispute must arrive before ${formatMoment(quote.deadline)}. `
        : `The time to answer the dispute ended at ${formatMoment(quote.deadline)}. `}
      Speeding up raises the highest Jurisdiction fee from {fee(quote.currentMaxFeeWei)} to {fee(quote.suggestedMaxFeeWei)} gwei
      and the tip in it from {fee(quote.currentPriorityFeeWei)} to {fee(quote.suggestedPriorityFeeWei)} gwei. It replaces
      this transaction and never sends the money twice.
    </p>
  );
}
