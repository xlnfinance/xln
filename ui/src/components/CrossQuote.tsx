import type { TokenDecimals } from '@xln/core/account/tx/units';
import { formatLimit } from '../runtime/format';

/**
 * An order across networks is done at the ask (resolveCrossJurisdictionExecutionPriceTicks): a seller gets his own
 * price also from a better bid, and a buyer gets the amount he asked for and pays less. So a better price in the
 * book is an offer to change the order, never what this order brings.
 */
export function CrossQuote({ best, order, sells, want, onUse }: {
  /** What the best price of the book would bring for the whole payment. */
  best: bigint | null;
  /** What this order asks for; null until the person has chosen an amount or a price. */
  order: bigint | null;
  /** The person sells the base asset of the market. */
  sells: boolean;
  want: { decimals: TokenDecimals; symbol: string };
  onUse: (amount: bigint) => void;
}) {
  const shown = (amount: bigint): string => `${formatLimit(amount, want.decimals)} ${want.symbol}`;
  // Whole lots can take the last raw units of an estimate that was just taken over, so the shown amounts are compared.
  const bookIsBetter = best !== null && order !== null && best > order && shown(best) !== shown(order);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      <span>
        {order === null
          ? 'The order may fill in parts.'
          : `Filled in full, this order brings you ${shown(order)}. It may fill in parts.`}
        {' An estimate is not a live cross-network quote.'}
      </span>
      {best !== null ? (
        <>
          <span>
            The book offers about {shown(best)} now
            {!bookIsBetter ? '.'
              : sells ? ', but a sale across Jurisdictions is done at your own price.'
              : ' for the same payment. At your price you get the amount you asked for and you pay less.'}
          </span>
          <button type="button" className="btn quiet sm" data-testid="swap-use-cross-quote" onClick={() => onUse(best)}>
            Use estimate
          </button>
        </>
      ) : null}
    </div>
  );
}
