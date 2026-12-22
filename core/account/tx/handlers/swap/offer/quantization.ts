import { UINT256_MAX } from '../../../../../protocol/boundary/integer-ranges';
import { FINANCIAL } from '../../../../../config/constants';
import {
  deriveSide,
  prepareSwapOrderForDimensions,
  quoteAmountAtPriceForDecimals,
  getSwapLotScaleForDecimals,
} from '../../../../../books/swap';
import { getSwapPairPolicyForDimensions } from '../../../../utils';
import type { SwapOfferTx } from './admission';

export type PreparedSwapOfferAmounts = {
  priceTicks: bigint;
  effectiveGiveAmount: bigint;
  effectiveWantAmount: bigint;
};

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

const validatePreparedAmounts = (
  effectiveGiveAmount: bigint,
  effectiveWantAmount: bigint,
): string | null => {
  if (effectiveGiveAmount < FINANCIAL.MIN_PAYMENT_AMOUNT || effectiveGiveAmount > UINT256_MAX) {
    return (
      `Quantized giveAmount out of bounds: ${effectiveGiveAmount} ` +
      `(min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`
    );
  }
  if (effectiveWantAmount < FINANCIAL.MIN_PAYMENT_AMOUNT || effectiveWantAmount > UINT256_MAX) {
    return (
      `Quantized wantAmount out of bounds: ${effectiveWantAmount} ` +
      `(min ${FINANCIAL.MIN_PAYMENT_AMOUNT}, max ${UINT256_MAX})`
    );
  }
  return null;
};

export type SwapOfferAmountResult = { ok: true; prepared: PreparedSwapOfferAmounts } | { ok: false; message: string };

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
  const amountError = validatePreparedAmounts(effectiveGiveAmount, effectiveWantAmount);
  if (amountError) return { ok: false, message: amountError };
  return { ok: true, prepared: { priceTicks, effectiveGiveAmount, effectiveWantAmount } };
};
