import { USD_CREDIT_MINOR_DECIMALS, type AccountCreditorEvaluation } from '@xln/core/account/credit-policy/types';
import type { AccountTokenView, AccountView } from '../views';

export type CreditWindow = Pick<AccountCreditorEvaluation,
  'usdCreditLimitMinor' | 'usdRemainingMinor' | 'tokens' | 'reduceOnly'>;

const min = (a: bigint, b: bigint) => a < b ? a : b;
const positive = (amount: bigint) => amount > 0n ? amount : 0n;

/** Only new unsecured debt consumes the shared limit. Holds already reduce inCapacity. */
export function receiveLane(token: AccountTokenView, policy: CreditWindow | undefined) {
  const d = token.derived;
  const free = positive(d.inCapacity - d.inPeerCredit);
  const lane = policy?.tokens.find(entry => entry.tokenId === token.tokenId);
  const unavailable = !policy || policy.reduceOnly ||
    (policy.usdCreditLimitMinor !== null && (policy.usdRemainingMinor ?? 0n) <= 0n);
  const credit = unavailable ? 0n : min(d.inPeerCredit, lane?.additionalCreditMinor ?? 0n);
  const incoming = min(d.inCapacity, min(lane?.availableReceiveMinor ?? free, free + credit));
  return { incoming, credit, free: min(incoming, free) };
}

/** Single-token limits are alternatives. Apply each bilateral USD pool once across its assets. */
export function receiveUsdBreakdown(
  accounts: readonly Pick<AccountView, 'dispute' | 'tokens' | 'creditorPolicy'>[],
  usdOf: (id: number, amount: bigint) => number,
  tokenId?: number,
) {
  let inDebtUsd = 0;
  let inCollUsd = 0;
  let inRoomUsd = 0;
  for (const account of accounts) {
    if (account.dispute !== 'none') continue;
    const policy = account.creditorPolicy;
    let room = 0;
    for (const token of account.tokens) {
      if (tokenId !== undefined && tokenId !== token.tokenId) continue;
      const { incoming, free } = receiveLane(token, policy);
      const collateral = min(free, token.derived.inCollateral);
      inCollUsd += usdOf(token.tokenId, collateral);
      inDebtUsd += usdOf(token.tokenId, free - collateral);
      room += usdOf(token.tokenId, incoming - free);
    }
    if (policy && policy.usdCreditLimitMinor !== null) {
      const remaining = positive(policy.usdRemainingMinor ?? 0n);
      const roomMinor = BigInt(Math.round(Math.max(0, room) * 10 ** USD_CREDIT_MINOR_DECIMALS));
      const cappedMinor = roomMinor < remaining ? roomMinor : remaining;
      room = Number(cappedMinor) / 10 ** USD_CREDIT_MINOR_DECIMALS;
    }
    inRoomUsd += room;
  }
  return { inDebtUsd, inCollUsd, inRoomUsd, receiveUsd: inDebtUsd + inCollUsd + inRoomUsd };
}
