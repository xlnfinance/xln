import type { CommandOutcomeEvent } from '@xln/frontend/lib/stores/network/paymentTerminalMonitor';
import { getSwapPairOrientation } from '@xln/core/account/utils';
import { deriveCanonicalCrossJurisdictionMarketForLegs } from '@xln/core/extensions/cross-j/market';
import { PRICE_DECIMALS, formatExactMoney, formatMoney } from '../format';
import type { TokenMeta } from '../token-meta';

export type SwapReceiptEvent = CommandOutcomeEvent & { name: 'SwapFilled' | 'CrossSwapClosed' };

/** Only a trade has a receipt. An order that waits, or that closed without a trade, exchanged nothing. */
export const isSwapReceipt = (event: CommandOutcomeEvent): event is SwapReceiptEvent =>
  event.name === 'SwapFilled' || (event.name === 'CrossSwapClosed' && String(event.data['targetAmount']) !== '0');

type Side = { tokenId: number; amount: bigint; network?: string };
const side = (tokenId: unknown, amount: unknown, network?: unknown): Side =>
  ({ tokenId: Number(tokenId), amount: BigInt(String(amount)), ...(network ? { network: String(network) } : {}) });

export function swapReceiptSides({ name, data }: SwapReceiptEvent): { gave: Side; bought: Side } {
  return name === 'SwapFilled'
    ? { gave: side(data['giveTokenId'], data['giveAmount']), bought: side(data['wantTokenId'], data['wantAmount']) }
    : {
      gave: side(data['sourceTokenId'], data['sourceAmount'], data['sourceJurisdiction']),
      bought: side(data['targetTokenId'], data['targetAmount'], data['targetJurisdiction']),
    };
}

/** The price reads as in the order form: quote tokens for one base token, before the fee. */
function priceText(gave: Side, bought: Side, giveMeta: TokenMeta, wantMeta: TokenMeta): string | null {
  const sells = gave.network && bought.network
    ? deriveCanonicalCrossJurisdictionMarketForLegs(gave.network, gave.tokenId, bought.network, bought.tokenId).sourceIsBase
    : getSwapPairOrientation(gave.tokenId, bought.tokenId).baseTokenId === gave.tokenId;
  const [base, baseMeta, quote, quoteMeta] = sells ? [gave, giveMeta, bought, wantMeta] : [bought, wantMeta, gave, giveMeta];
  const divisor = base.amount * 10n ** BigInt(quoteMeta.decimals);
  if (divisor === 0n) return null;
  const ticks = (quote.amount * 10n ** BigInt(baseMeta.decimals + PRICE_DECIMALS) + divisor / 2n) / divisor;
  return `${formatMoney(ticks, PRICE_DECIMALS, 4)} ${quoteMeta.symbol} for 1 ${baseMeta.symbol}`;
}

/** Every line of the receipt of one committed trade, on screen and in the copy. */
export function swapReceiptView(event: SwapReceiptEvent, giveMeta: TokenMeta, wantMeta: TokenMeta) {
  const { data, name } = event;
  const { gave, bought } = swapReceiptSides(event);
  // A close across networks does not name its fee: unknown, never zero.
  const fee = name === 'SwapFilled' ? BigInt(String(data['feeAmount'])) : null;
  const left = name === 'SwapFilled' ? BigInt(String(data['remainingGiveAmount'])) : 0n;
  const money = (amount: bigint, meta: TokenMeta): string => `${formatExactMoney(amount, meta.decimals)} ${meta.symbol}`;
  const got = money(bought.amount - (fee ?? 0n), wantMeta);
  const given = money(gave.amount, giveMeta);
  return {
    title: left === 0n ? 'Swapped' : 'Swapped in part',
    got,
    gave: given,
    orderId: String(data['offerId'] ?? data['orderId']),
    counterpartyId: String(data['counterpartyId']).toLowerCase(),
    rows: [
      ['You gave', given],
      ['You got', got],
      ['Price', priceText(gave, bought, giveMeta, wantMeta) ?? 'Not recorded'],
      ['Fee', fee === null ? 'Not recorded' : fee === 0n ? 'Free' : money(fee, wantMeta)],
      ...(left === 0n ? [] : [[data['closed'] === true ? 'Not swapped, free again' : 'Still waits in the order', money(left, giveMeta)] as const]),
    ] as ReadonlyArray<readonly [label: string, value: string]>,
  };
}
