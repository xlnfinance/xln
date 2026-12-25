/**
 * Commercial OTC desk workflow for `@xln/sdk`:
 * firm quote request -> canonical firm quote -> replay-safe signed accept ->
 * dual-leg settlement & accounting reconciliation receipt (JSON + CSV) with
 * strict unaffiliated-Entity MML attribution.
 *
 * Pure, zero-dependency, exact BigInt arithmetic (no floats, no silent defaults).
 */

import { PRICE_TICK_SCALE } from './mm-bot';

const ENTITY_ID_RE = /^0x[0-9a-f]{64}$/i;
const ORDER_ID_RE = /^[A-Za-z0-9._:-]{4,96}$/;
const JURISDICTION_ID_RE = /^[A-Za-z0-9._:-]{2,64}$/;
const HEX_SHA256_RE = /^0x[0-9a-f]{64}$/;

export type OtcQuoteRequestInput = Readonly<{
  requestId: string;
  makerEntityId: string;
  takerEntityId: string;
  sourceJurisdictionId: string;
  targetJurisdictionId: string;
  sellTokenId: number;
  buyTokenId: number;
  sellAmountMinor: bigint;
  maxSlippageBps: bigint;
  ttlMs: number;
  nowMs: number;
}>;

export type OtcQuoteRequest = Readonly<{
  requestId: string;
  makerEntityId: string;
  takerEntityId: string;
  sourceJurisdictionId: string;
  targetJurisdictionId: string;
  sellTokenId: number;
  buyTokenId: number;
  sellAmountMinor: bigint;
  maxSlippageBps: bigint;
  createdAtMs: number;
  expiresAtMs: number;
}>;

export type OtcFirmQuoteInput = Readonly<{
  quoteId: string;
  requestId: string;
  makerEntityId: string;
  takerEntityId: string;
  sourceJurisdictionId: string;
  targetJurisdictionId: string;
  sellTokenId: number;
  buyTokenId: number;
  sellAmountMinor: bigint;
  buyAmountMinor: bigint;
  feeBps: bigint;
  issuedAtMs: number;
  expiresAtMs: number;
}>;

export type OtcFirmQuote = OtcFirmQuoteInput &
  Readonly<{
    impliedRateTicks: bigint;
    quoteDigest: string;
  }>;

export type OtcSignedAccept = Readonly<{
  clientOrderId: string;
  quoteId: string;
  quoteDigest: string;
  takerEntityId: string;
  makerEntityId: string;
  minReceiveMinor: bigint;
  acceptedAtMs: number;
  message: string;
  signature: string;
}>;

export type OtcLegStatus = Readonly<{
  jurisdictionId: string;
  tokenId: number;
  amountMinor: bigint;
  status: 'pending' | 'settled' | 'failed';
  proofNonce?: number;
  frameHeight?: number;
  txHash?: string;
}>;

export type OtcReconciliationInput = Readonly<{
  accept: OtcSignedAccept;
  quote: OtcFirmQuote;
  sourceLeg: OtcLegStatus;
  targetLeg: OtcLegStatus;
  bilateralNetBeforeMinor: bigint;
  notionalUsdCents: bigint;
  counterpartiesAffiliated: boolean;
  settledAtMs: number;
}>;

export type OtcReconciliationReceipt = Readonly<{
  clientOrderId: string;
  quoteId: string;
  quoteDigest: string;
  makerEntityId: string;
  takerEntityId: string;
  status: 'pending' | 'settled' | 'failed';
  sourceLeg: OtcLegStatus;
  targetLeg: OtcLegStatus;
  bilateralNetBeforeMinor: bigint;
  bilateralNetAfterMinor: bigint;
  notionalUsdCents: bigint;
  counterpartiesAffiliated: boolean;
  /** Unaffiliated commercial obligation only; affiliated or unsettled fills are strictly 0n. */
  mmlEligibleObligationUsdCents: bigint;
  settledAtMs: number;
}>;

export type OtcMessageSigner = (message: string) => Promise<string> | string;
export type OtcMessageVerifier = (
  message: string,
  signature: string,
  expectedSignerEntityId: string,
) => Promise<boolean> | boolean;

const normalizeEntityId = (raw: string, field: string): string => {
  const id = raw.trim().toLowerCase();
  if (!ENTITY_ID_RE.test(id)) throw new Error(`XLN_SDK_OTC_${field}_INVALID:${raw}`);
  return id;
};

const requireId = (raw: string, pattern: RegExp, code: string): string => {
  const value = raw.trim();
  if (!pattern.test(value)) throw new Error(`${code}:${raw}`);
  return value;
};

const requirePositiveInt = (value: number, code: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${code}:${String(value)}`);
  return value;
};

const requirePositiveBigInt = (value: bigint, code: string): bigint => {
  if (typeof value !== 'bigint' || value <= 0n) throw new Error(`${code}:${String(value)}`);
  return value;
};

const sha256Hex = async (payload: string): Promise<string> => {
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return `0x${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
};

const buildCanonicalQuoteString = (input: OtcFirmQuoteInput): string =>
  [
    'xln:otc:quote:v1',
    input.quoteId,
    input.requestId,
    input.makerEntityId,
    input.takerEntityId,
    input.sourceJurisdictionId,
    input.targetJurisdictionId,
    String(input.sellTokenId),
    String(input.buyTokenId),
    input.sellAmountMinor.toString(),
    input.buyAmountMinor.toString(),
    input.feeBps.toString(),
    String(input.issuedAtMs),
    String(input.expiresAtMs),
  ].join('|');

/** Validate and normalize an institutional OTC quote request (rejects self-dealing). */
export const createOtcQuoteRequest = (input: OtcQuoteRequestInput): OtcQuoteRequest => {
  const requestId = requireId(input.requestId, ORDER_ID_RE, 'XLN_SDK_OTC_REQUEST_ID_INVALID');
  const makerEntityId = normalizeEntityId(input.makerEntityId, 'MAKER');
  const takerEntityId = normalizeEntityId(input.takerEntityId, 'TAKER');
  if (makerEntityId === takerEntityId) throw new Error('XLN_SDK_OTC_SELF_DEAL_FORBIDDEN');
  const sourceJurisdictionId = requireId(
    input.sourceJurisdictionId,
    JURISDICTION_ID_RE,
    'XLN_SDK_OTC_SOURCE_JURISDICTION_INVALID',
  );
  const targetJurisdictionId = requireId(
    input.targetJurisdictionId,
    JURISDICTION_ID_RE,
    'XLN_SDK_OTC_TARGET_JURISDICTION_INVALID',
  );
  const sellTokenId = requirePositiveInt(input.sellTokenId, 'XLN_SDK_OTC_SELL_TOKEN_INVALID');
  const buyTokenId = requirePositiveInt(input.buyTokenId, 'XLN_SDK_OTC_BUY_TOKEN_INVALID');
  const sellAmountMinor = requirePositiveBigInt(input.sellAmountMinor, 'XLN_SDK_OTC_SELL_AMOUNT_INVALID');
  if (input.maxSlippageBps < 0n || input.maxSlippageBps > 1_000n) {
    throw new Error(`XLN_SDK_OTC_SLIPPAGE_OUT_OF_RANGE:${input.maxSlippageBps.toString()}`);
  }
  const ttlMs = requirePositiveInt(input.ttlMs, 'XLN_SDK_OTC_TTL_INVALID');
  const createdAtMs = requirePositiveInt(input.nowMs, 'XLN_SDK_OTC_NOW_INVALID');
  const expiresAtMs = createdAtMs + ttlMs;
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= createdAtMs) {
    throw new Error(`XLN_SDK_OTC_EXPIRES_AT_INVALID:${String(expiresAtMs)}`);
  }
  return {
    requestId,
    makerEntityId,
    takerEntityId,
    sourceJurisdictionId,
    targetJurisdictionId,
    sellTokenId,
    buyTokenId,
    sellAmountMinor,
    maxSlippageBps: input.maxSlippageBps,
    createdAtMs,
    expiresAtMs,
  };
};

/** Create a deterministic firm OTC quote bound to an exact SHA-256 digest and BigInt tick rate. */
export const createOtcFirmQuote = async (input: OtcFirmQuoteInput): Promise<OtcFirmQuote> => {
  const quoteId = requireId(input.quoteId, ORDER_ID_RE, 'XLN_SDK_OTC_QUOTE_ID_INVALID');
  const requestId = requireId(input.requestId, ORDER_ID_RE, 'XLN_SDK_OTC_REQUEST_ID_INVALID');
  const makerEntityId = normalizeEntityId(input.makerEntityId, 'MAKER');
  const takerEntityId = normalizeEntityId(input.takerEntityId, 'TAKER');
  if (makerEntityId === takerEntityId) throw new Error('XLN_SDK_OTC_SELF_DEAL_FORBIDDEN');
  const sourceJurisdictionId = requireId(
    input.sourceJurisdictionId,
    JURISDICTION_ID_RE,
    'XLN_SDK_OTC_SOURCE_JURISDICTION_INVALID',
  );
  const targetJurisdictionId = requireId(
    input.targetJurisdictionId,
    JURISDICTION_ID_RE,
    'XLN_SDK_OTC_TARGET_JURISDICTION_INVALID',
  );
  const sellTokenId = requirePositiveInt(input.sellTokenId, 'XLN_SDK_OTC_SELL_TOKEN_INVALID');
  const buyTokenId = requirePositiveInt(input.buyTokenId, 'XLN_SDK_OTC_BUY_TOKEN_INVALID');
  const sellAmountMinor = requirePositiveBigInt(input.sellAmountMinor, 'XLN_SDK_OTC_SELL_AMOUNT_INVALID');
  const buyAmountMinor = requirePositiveBigInt(input.buyAmountMinor, 'XLN_SDK_OTC_BUY_AMOUNT_INVALID');
  if (input.feeBps < 0n || input.feeBps > 500n) {
    throw new Error(`XLN_SDK_OTC_FEE_BPS_OUT_OF_RANGE:${input.feeBps.toString()}`);
  }
  const issuedAtMs = requirePositiveInt(input.issuedAtMs, 'XLN_SDK_OTC_ISSUED_AT_INVALID');
  const expiresAtMs = requirePositiveInt(input.expiresAtMs, 'XLN_SDK_OTC_EXPIRES_AT_INVALID');
  if (expiresAtMs <= issuedAtMs) throw new Error('XLN_SDK_OTC_EXPIRY_BEFORE_ISSUE');

  const normalized: OtcFirmQuoteInput = {
    quoteId,
    requestId,
    makerEntityId,
    takerEntityId,
    sourceJurisdictionId,
    targetJurisdictionId,
    sellTokenId,
    buyTokenId,
    sellAmountMinor,
    buyAmountMinor,
    feeBps: input.feeBps,
    issuedAtMs,
    expiresAtMs,
  };
  const impliedRateTicks = (buyAmountMinor * PRICE_TICK_SCALE) / sellAmountMinor;
  if (impliedRateTicks <= 0n) throw new Error('XLN_SDK_OTC_IMPLIED_RATE_ZERO');
  const quoteDigest = await sha256Hex(buildCanonicalQuoteString(normalized));
  return { ...normalized, impliedRateTicks, quoteDigest };
};

export const buildOtcAcceptMessage = (params: {
  clientOrderId: string;
  quoteId: string;
  quoteDigest: string;
  takerEntityId: string;
  makerEntityId: string;
  minReceiveMinor: bigint;
  acceptedAtMs: number;
}): string =>
  [
    'xln:otc:accept:v1',
    params.clientOrderId,
    params.quoteId,
    params.quoteDigest,
    params.takerEntityId,
    params.makerEntityId,
    params.minReceiveMinor.toString(),
    String(params.acceptedAtMs),
  ].join('|');

/** Sign a replay-safe taker acceptance for an unexpired firm OTC quote. */
export const signOtcAccept = async (params: {
  quote: OtcFirmQuote;
  clientOrderId: string;
  minReceiveMinor: bigint;
  acceptedAtMs: number;
  sign: OtcMessageSigner;
}): Promise<OtcSignedAccept> => {
  const clientOrderId = requireId(params.clientOrderId, ORDER_ID_RE, 'XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID');
  const minReceiveMinor = requirePositiveBigInt(params.minReceiveMinor, 'XLN_SDK_OTC_MIN_RECEIVE_INVALID');
  const acceptedAtMs = requirePositiveInt(params.acceptedAtMs, 'XLN_SDK_OTC_ACCEPTED_AT_INVALID');
  const expectedDigest = await sha256Hex(buildCanonicalQuoteString(params.quote));
  if (!HEX_SHA256_RE.test(params.quote.quoteDigest) || params.quote.quoteDigest !== expectedDigest) {
    throw new Error('XLN_SDK_OTC_QUOTE_DIGEST_MISMATCH');
  }
  if (acceptedAtMs < params.quote.issuedAtMs) throw new Error('XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE');
  if (acceptedAtMs > params.quote.expiresAtMs) throw new Error('XLN_SDK_OTC_QUOTE_EXPIRED');
  if (minReceiveMinor > params.quote.buyAmountMinor) {
    throw new Error('XLN_SDK_OTC_MIN_RECEIVE_EXCEEDS_QUOTE');
  }
  const message = buildOtcAcceptMessage({
    clientOrderId,
    quoteId: params.quote.quoteId,
    quoteDigest: params.quote.quoteDigest,
    takerEntityId: params.quote.takerEntityId,
    makerEntityId: params.quote.makerEntityId,
    minReceiveMinor,
    acceptedAtMs,
  });
  const signature = (await params.sign(message)).trim();
  if (!signature) throw new Error('XLN_SDK_OTC_SIGNATURE_EMPTY');
  return {
    clientOrderId,
    quoteId: params.quote.quoteId,
    quoteDigest: params.quote.quoteDigest,
    takerEntityId: params.quote.takerEntityId,
    makerEntityId: params.quote.makerEntityId,
    minReceiveMinor,
    acceptedAtMs,
    message,
    signature,
  };
};

/** Fail-closed verification of a taker's signed OTC acceptance against the firm quote. */
export const verifyOtcAccept = async (params: {
  quote: OtcFirmQuote;
  accept: OtcSignedAccept;
  verify: OtcMessageVerifier;
}): Promise<void> => {
  const expectedDigest = await sha256Hex(buildCanonicalQuoteString(params.quote));
  if (!HEX_SHA256_RE.test(params.quote.quoteDigest) || params.quote.quoteDigest !== expectedDigest) {
    throw new Error('XLN_SDK_OTC_QUOTE_DIGEST_MISMATCH');
  }
  if (!HEX_SHA256_RE.test(params.accept.quoteDigest) || params.accept.quoteDigest !== expectedDigest) {
    throw new Error('XLN_SDK_OTC_QUOTE_DIGEST_MISMATCH');
  }
  const clientOrderId = requireId(params.accept.clientOrderId, ORDER_ID_RE, 'XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID');
  if (params.accept.clientOrderId !== clientOrderId) {
    throw new Error(`XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID:${params.accept.clientOrderId}`);
  }
  if (params.accept.quoteId !== params.quote.quoteId) throw new Error('XLN_SDK_OTC_QUOTE_ID_MISMATCH');
  if (params.accept.takerEntityId !== params.quote.takerEntityId) throw new Error('XLN_SDK_OTC_TAKER_MISMATCH');
  if (params.accept.makerEntityId !== params.quote.makerEntityId) throw new Error('XLN_SDK_OTC_MAKER_MISMATCH');
  const acceptedAtMs = requirePositiveInt(params.accept.acceptedAtMs, 'XLN_SDK_OTC_ACCEPTED_AT_INVALID');
  if (acceptedAtMs < params.quote.issuedAtMs) throw new Error('XLN_SDK_OTC_ACCEPTED_BEFORE_ISSUE');
  if (acceptedAtMs > params.quote.expiresAtMs) throw new Error('XLN_SDK_OTC_QUOTE_EXPIRED');
  if (
    typeof params.accept.minReceiveMinor !== 'bigint' ||
    params.accept.minReceiveMinor <= 0n ||
    params.accept.minReceiveMinor > params.quote.buyAmountMinor
  ) {
    throw new Error('XLN_SDK_OTC_MIN_RECEIVE_EXCEEDS_QUOTE');
  }
  const expectedMessage = buildOtcAcceptMessage(params.accept);
  if (params.accept.message !== expectedMessage) throw new Error('XLN_SDK_OTC_ACCEPT_MESSAGE_TAMPERED');
  const valid = await params.verify(expectedMessage, params.accept.signature, params.quote.takerEntityId);
  if (!valid) throw new Error('XLN_SDK_OTC_ACCEPT_SIGNATURE_INVALID');
};

/**
 * Produce an auditable OTC trade reconciliation receipt.
 * Settled ONLY when both legs are settled; MML attribution is strictly 0n for
 * affiliated entities or unsettled fills.
 */
export const buildOtcReconciliationReceipt = (input: OtcReconciliationInput): OtcReconciliationReceipt => {
  if (
    !HEX_SHA256_RE.test(input.quote.quoteDigest) ||
    input.accept.quoteId !== input.quote.quoteId ||
    input.accept.quoteDigest !== input.quote.quoteDigest
  ) {
    throw new Error('XLN_SDK_OTC_RECONCILIATION_QUOTE_MISMATCH');
  }
  if (input.accept.takerEntityId !== input.quote.takerEntityId) throw new Error('XLN_SDK_OTC_TAKER_MISMATCH');
  if (input.accept.makerEntityId !== input.quote.makerEntityId) throw new Error('XLN_SDK_OTC_MAKER_MISMATCH');
  const clientOrderId = requireId(input.accept.clientOrderId, ORDER_ID_RE, 'XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID');
  if (input.accept.clientOrderId !== clientOrderId) {
    throw new Error(`XLN_SDK_OTC_CLIENT_ORDER_ID_INVALID:${input.accept.clientOrderId}`);
  }
  if (
    typeof input.accept.minReceiveMinor !== 'bigint' ||
    input.accept.minReceiveMinor <= 0n ||
    input.accept.minReceiveMinor > input.quote.buyAmountMinor
  ) {
    throw new Error('XLN_SDK_OTC_MIN_RECEIVE_EXCEEDS_QUOTE');
  }
  if (input.sourceLeg.jurisdictionId !== input.quote.sourceJurisdictionId) {
    throw new Error('XLN_SDK_OTC_SOURCE_JURISDICTION_MISMATCH');
  }
  if (input.sourceLeg.tokenId !== input.quote.sellTokenId) {
    throw new Error('XLN_SDK_OTC_SOURCE_TOKEN_MISMATCH');
  }
  const sourceAmountMinor = requirePositiveBigInt(input.sourceLeg.amountMinor, 'XLN_SDK_OTC_SOURCE_AMOUNT_INVALID');
  if (sourceAmountMinor !== input.quote.sellAmountMinor) {
    throw new Error('XLN_SDK_OTC_SOURCE_AMOUNT_MISMATCH');
  }
  if (input.targetLeg.jurisdictionId !== input.quote.targetJurisdictionId) {
    throw new Error('XLN_SDK_OTC_TARGET_JURISDICTION_MISMATCH');
  }
  if (input.targetLeg.tokenId !== input.quote.buyTokenId) {
    throw new Error('XLN_SDK_OTC_TARGET_TOKEN_MISMATCH');
  }
  const targetAmountMinor = requirePositiveBigInt(input.targetLeg.amountMinor, 'XLN_SDK_OTC_TARGET_AMOUNT_INVALID');
  if (targetAmountMinor < input.accept.minReceiveMinor) {
    throw new Error('XLN_SDK_OTC_TARGET_SHORTFALL');
  }
  if (typeof input.bilateralNetBeforeMinor !== 'bigint') {
    throw new Error('XLN_SDK_OTC_BILATERAL_NET_INVALID');
  }
  if (typeof input.notionalUsdCents !== 'bigint' || input.notionalUsdCents < 0n) {
    throw new Error('XLN_SDK_OTC_NOTIONAL_INVALID');
  }
  const settledAtMs = requirePositiveInt(input.settledAtMs, 'XLN_SDK_OTC_SETTLED_AT_INVALID');
  const status: OtcReconciliationReceipt['status'] =
    input.sourceLeg.status === 'failed' || input.targetLeg.status === 'failed'
      ? 'failed'
      : input.sourceLeg.status === 'settled' && input.targetLeg.status === 'settled'
        ? 'settled'
        : 'pending';
  const bilateralNetAfterMinor =
    status === 'settled' ? input.bilateralNetBeforeMinor + sourceAmountMinor : input.bilateralNetBeforeMinor;
  const mmlEligibleObligationUsdCents =
    status === 'settled' && !input.counterpartiesAffiliated ? input.notionalUsdCents : 0n;
  return {
    clientOrderId: input.accept.clientOrderId,
    quoteId: input.quote.quoteId,
    quoteDigest: input.quote.quoteDigest,
    makerEntityId: input.quote.makerEntityId,
    takerEntityId: input.quote.takerEntityId,
    status,
    sourceLeg: input.sourceLeg,
    targetLeg: input.targetLeg,
    bilateralNetBeforeMinor: input.bilateralNetBeforeMinor,
    bilateralNetAfterMinor,
    notionalUsdCents: input.notionalUsdCents,
    counterpartiesAffiliated: input.counterpartiesAffiliated,
    mmlEligibleObligationUsdCents,
    settledAtMs,
  };
};

const escapeCsvCell = (raw: string): string => {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Format OTC reconciliation receipts as a formula-safe RFC-4180 accounting CSV. */
export const formatOtcReconciliationCsv = (receipts: readonly OtcReconciliationReceipt[]): string => {
  const header = [
    'client_order_id',
    'quote_id',
    'status',
    'maker_entity_id',
    'taker_entity_id',
    'source_jurisdiction',
    'source_token_id',
    'source_amount_minor',
    'target_jurisdiction',
    'target_token_id',
    'target_amount_minor',
    'bilateral_net_before_minor',
    'bilateral_net_after_minor',
    'notional_usd_cents',
    'affiliated',
    'mml_eligible_usd_cents',
    'settled_at_ms',
  ].join(',');
  const rows = receipts.map(r =>
    [
      r.clientOrderId,
      r.quoteId,
      r.status,
      r.makerEntityId,
      r.takerEntityId,
      r.sourceLeg.jurisdictionId,
      String(r.sourceLeg.tokenId),
      r.sourceLeg.amountMinor.toString(),
      r.targetLeg.jurisdictionId,
      String(r.targetLeg.tokenId),
      r.targetLeg.amountMinor.toString(),
      r.bilateralNetBeforeMinor.toString(),
      r.bilateralNetAfterMinor.toString(),
      r.notionalUsdCents.toString(),
      String(r.counterpartiesAffiliated),
      r.mmlEligibleObligationUsdCents.toString(),
      String(r.settledAtMs),
    ]
      .map(escapeCsvCell)
      .join(','),
  );
  return [header, ...rows].join('\n');
};
