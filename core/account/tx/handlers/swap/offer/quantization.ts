import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import { FINANCIAL } from '../../../../../config/constants';
import {
  deriveSide,
  prepareSwapOrderForDimensions,
  quoteAmountAtPriceForDecimals,
  getSwapLotScaleForDecimals,
} from '../../../../../books/swap';
import { getSwapPairPolicyForDimensions } from '../../../../utils';
import type { AccountTx } from '../../../../../types/account';

type SwapOfferTx = Extract<AccountTx, { type: 'swap_offer' }>;

type SwapOfferAmountResult =
  | { ok: true; prepared: { priceTicks: bigint; effectiveGiveAmount: bigint; effectiveWantAmount: bigint } }
  | { ok: false; message: string };

const resolveSameJurisdictionPrice = (
  tx: SwapOfferTx,
  stepTicks: bigint,
): { ok: true; priceTicks: bigint } | { ok: false; message: string } => {
  const { giveTokenId, wantTokenId, giveAmount, wantAmount, priceTicks: input } = tx.data;
  const prepared = prepareSwapOrderForDimensions(giveTokenId, wantTokenId, giveAmount, wantAmount, {
    giveTokenDecimals: tx.data.giveTokenDecimals,
    wantTokenDecimals: tx.data.wantTokenDecimals,
  });
  if (!prepared) {
    return { ok: false, message: 'Invalid price ratio or order too small after canonical quantization' };
  }
  if (input === undefined) return { ok: true, priceTicks: prepared.priceTicks };
  if (input <= 0n) return { ok: false, message: `Invalid explicit priceTicks: ${input}` };
  const alignedInput = (input / stepTicks) * stepTicks;
  if (alignedInput !== input) {
    return {
      ok: false,
      message: `Explicit priceTicks must align to step ${stepTicks.toString()} (got ${input.toString()})`,
    };
  }
  const tickDrift = input > prepared.priceTicks ? input - prepared.priceTicks : prepared.priceTicks - input;
  if (tickDrift > stepTicks) {
    return {
      ok: false,
      message:
        `Price mismatch after deterministic quantization: expected ` +
        `${prepared.priceTicks.toString()}, got ${input.toString()} ` +
        `(drift ${tickDrift} > step ${stepTicks})`,
    };
  }
  // A one-step integer round-trip drift is expected; the explicit tick remains
  // the signed user intent and therefore owns the final book level.
  return { ok: true, priceTicks: input };
};

export const prepareSwapOfferAmounts = (tx: SwapOfferTx): SwapOfferAmountResult => {
  const { giveTokenId, wantTokenId, giveAmount, wantAmount, giveTokenDecimals, wantTokenDecimals } = tx.data;
  const givesBase = deriveSide(giveTokenId, wantTokenId) === 1;
  const rawBaseAmount = givesBase ? giveAmount : wantAmount;
  const [baseTokenId, quoteTokenId] = givesBase ? [giveTokenId, wantTokenId] : [wantTokenId, giveTokenId];
  const [baseTokenDecimals, quoteTokenDecimals] = givesBase
    ? [giveTokenDecimals, wantTokenDecimals]
    : [wantTokenDecimals, giveTokenDecimals];
  const lotScale = getSwapLotScaleForDecimals(baseTokenDecimals);
  if (rawBaseAmount < lotScale) {
    return { ok: false, message: `Order too small for lot size (${lotScale.toString()} base units)` };
  }
  const pairPolicy = getSwapPairPolicyForDimensions(baseTokenId, quoteTokenId, baseTokenDecimals, quoteTokenDecimals);
  const price = resolveSameJurisdictionPrice(tx, BigInt(Math.max(1, pairPolicy.priceStepTicks ?? 1)));
  if (!price.ok) return price;
  const { priceTicks } = price;
  const baseAmount = (rawBaseAmount / lotScale) * lotScale;
  const quoteAmount = quoteAmountAtPriceForDecimals(baseTokenDecimals, quoteTokenDecimals, baseAmount, priceTicks);
  const [effectiveGiveAmount, effectiveWantAmount] = givesBase ? [baseAmount, quoteAmount] : [quoteAmount, baseAmount];
  for (const [name, amount] of [['giveAmount', effectiveGiveAmount], ['wantAmount', effectiveWantAmount]] as const) {
    if (amount < FINANCIAL.MIN_PAYMENT_AMOUNT || amount > UINT256_MAX) {
      return {
        ok: false,
        message: `Quantized ${name} out of bounds: ${amount} (min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`,
      };
    }
  }
  return { ok: true, prepared: { priceTicks, effectiveGiveAmount, effectiveWantAmount } };
};
