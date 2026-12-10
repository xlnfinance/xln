import { CATALOG_TOKENS } from '../../../jurisdiction/machine/config/default-tokens';
import type { CreditRequest } from './proof';

export const CREDIT_POLICY = Object.freeze({
  baseUsd: 50_000_000n,
  borrowerCapUsd: 500_000_000n,
  dailyCapUsd: 500_000_000n,
  baseBits: 16,
  testnetChains: [31337, 31338, 11155111, 3448148188] as readonly number[],
  tiers: [
    { ageDays: 7, volumeUsd: 100_000_000n, repaid: 1, limitUsd: 100_000_000n },
    { ageDays: 30, volumeUsd: 1_000_000_000n, repaid: 3, limitUsd: 500_000_000n },
  ],
});

export type CreditFacts = {
  chainId: number;
  ageDays: number;
  volumeUsd: bigint;
  repaid: number;
  adverse: boolean;
  epochChanged: boolean;
  exposureUsd: bigint;
};

const parseRequestAmount = (value: unknown): bigint => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error('CREDIT_AMOUNT_INVALID');
};

const requireNonNegativeBigInt = (value: unknown, code: string): bigint => {
  if (typeof value !== 'bigint' || value < 0n) throw new Error(code);
  return value;
};

const requireNonNegativeSafeInt = (value: unknown, code: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(code);
  return value;
};

/** Round exposure UP: splitting requests must never erase a fractional micro-dollar. */
export function creditUsd(tokenId: number, amount: bigint): bigint {
  if (typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId < 1) {
    throw new Error('USD_RATE_UNAVAILABLE');
  }
  const token = CATALOG_TOKENS[tokenId - 1];
  if (!token || typeof amount !== 'bigint' || amount <= 0n) throw new Error('USD_RATE_UNAVAILABLE');
  const scale = 10n ** BigInt(token.decimals);
  return (amount * token.usdMicros + scale - 1n) / scale;
}

export function creditDifficulty(usd: bigint): number {
  if (typeof usd !== 'bigint' || usd <= 0n) throw new Error('CREDIT_USD_INVALID');
  let bits = CREDIT_POLICY.baseBits;
  for (let units = (usd + CREDIT_POLICY.baseUsd - 1n) / CREDIT_POLICY.baseUsd; units > 1n; units = (units + 1n) / 2n)
    bits++;
  return Math.min(32, bits);
}

export function scoreCredit(request: CreditRequest, facts: CreditFacts, spentUsd: bigint) {
  if (!request || typeof request !== 'object') throw new Error('CREDIT_REQUEST_INVALID');
  if (!facts || typeof facts !== 'object') throw new Error('CREDIT_FACTS_INVALID');
  const amount = parseRequestAmount(request.amount);
  const usd = creditUsd(request.tokenId, amount);
  const ageDays = requireNonNegativeSafeInt(facts.ageDays, 'CREDIT_FACTS_AGE_INVALID');
  const repaid = requireNonNegativeSafeInt(facts.repaid, 'CREDIT_FACTS_REPAID_INVALID');
  const volumeUsd = requireNonNegativeBigInt(facts.volumeUsd, 'CREDIT_FACTS_VOLUME_INVALID');
  const exposureUsd = requireNonNegativeBigInt(facts.exposureUsd, 'CREDIT_FACTS_EXPOSURE_INVALID');
  const checkedSpentUsd = requireNonNegativeBigInt(spentUsd, 'CREDIT_SPENT_USD_INVALID');
  if (typeof facts.adverse !== 'boolean') throw new Error('CREDIT_FACTS_ADVERSE_INVALID');
  if (typeof facts.epochChanged !== 'boolean') throw new Error('CREDIT_FACTS_EPOCH_INVALID');
  if (typeof facts.chainId !== 'number' || !Number.isSafeInteger(facts.chainId)) {
    throw new Error('CREDIT_FACTS_CHAIN_ID_INVALID');
  }

  let limitUsd: bigint = CREDIT_POLICY.baseUsd;
  for (const tier of CREDIT_POLICY.tiers) {
    if (ageDays >= tier.ageDays && volumeUsd >= tier.volumeUsd && repaid >= tier.repaid)
      limitUsd = tier.limitUsd;
  }
  const reason = !CREDIT_POLICY.testnetChains.includes(facts.chainId)
    ? 'TESTNET_ONLY'
    : facts.epochChanged
      ? 'ACCOUNT_EPOCH_REVIEW_REQUIRED'
      : facts.adverse
        ? 'DEFAULT_OR_DISPUTE'
        : usd + exposureUsd > limitUsd || usd + exposureUsd > CREDIT_POLICY.borrowerCapUsd
          ? 'BORROWER_LIMIT'
          : checkedSpentUsd + usd > CREDIT_POLICY.dailyCapUsd
            ? 'DAILY_LIMIT'
            : null;
  return { approved: reason === null, reason, usd, limitUsd, bits: creditDifficulty(usd) };
}
