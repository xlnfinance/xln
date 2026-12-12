import {
  accountLendingBalances,
  type AccountLendingBalanceSource,
} from '@xln/core/node/api/public/runtime-module';

export type SignedLendingAccount = AccountLendingBalanceSource & {
  lendingBalances?: ReadonlyMap<number, bigint>;
  state: AccountLendingBalanceSource['state'] & {
    leftEntity: string;
    rightEntity: string;
  };
};

/** Signed lending claims from the local entity's perspective at the confirmed
 * Account frames. Both wallet shells derive this from the same canonical core
 * `accountLendingBalances` projection rather than polling a hub HTTP API.
 */
export function walletLendingBalance(
  entityId: string,
  accounts: Iterable<SignedLendingAccount> | null | undefined,
): Map<number, bigint> {
  const owner = entityId.trim().toLowerCase();
  const totals = new Map<number, bigint>();
  if (!owner || !accounts) return totals;
  for (const account of accounts) {
    const left = account.state.leftEntity.trim().toLowerCase();
    const right = account.state.rightEntity.trim().toLowerCase();
    if (owner !== left && owner !== right) {
      throw new Error(`LENDING_BALANCE_OWNER_MISMATCH:${owner}`);
    }
    const isLeft = owner === left;
    const perToken = account.lendingBalances ?? accountLendingBalances(account);
    for (const [tokenId, leftAmount] of perToken) {
      const signed = isLeft ? leftAmount : -leftAmount;
      const next = (totals.get(tokenId) ?? 0n) + signed;
      if (next === 0n) totals.delete(tokenId);
      else totals.set(tokenId, next);
    }
  }
  return totals;
}
