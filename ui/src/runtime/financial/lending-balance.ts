import type { AccountView, WalletView } from '../views';

type LendingWallet = {
  accounts: ReadonlyArray<{ isLeft: boolean; doc: Pick<AccountView['doc'], 'lendingBalances'> }>;
};

/** The current signed Account view owns both assets and liabilities. */
export function walletLendingBalance(wallet: LendingWallet): Map<number, bigint> {
  const totals = new Map<number, bigint>();
  for (const account of wallet.accounts) {
    for (const [token, leftAmount] of account.doc.lendingBalances) {
      const amount = account.isLeft ? leftAmount : -leftAmount;
      totals.set(token, (totals.get(token) ?? 0n) + amount);
    }
  }
  return totals;
}

/** Savings and loans of this wallet in one Account. Both sides signed them, so they need no answer of the bank. */
export function signedLendingPositions(
  account: { isLeft: boolean; doc: { state: Pick<AccountView['doc']['state'], 'subcontracts'> } },
  tokenId: number,
): Array<{ id: string; saved: boolean; principal: bigint; endsAt: number | null }> {
  return [...(account.doc.state.subcontracts ?? [])].flatMap(([id, claim]) => {
    if (!('kind' in claim) || claim.tokenId !== tokenId) return [];
    const saved = claim.kind !== 'loan';
    // The other side of the same claim belongs to the counterparty.
    if (saved !== (claim.creditorIsLeft === account.isLeft)) return [];
    return [{ id, saved, principal: claim.principal, endsAt: claim.kind === 'demand' ? null : claim.openedAt + claim.termMs }];
  });
}

/** Per-Account signed lending claims without cross-account netting (so savings never mask loans). */
export function walletLendingClaims(wallet: LendingWallet): Array<readonly [number, bigint]> {
  const claims: Array<readonly [number, bigint]> = [];
  for (const account of wallet.accounts) {
    for (const [tokenId, leftAmount] of account.doc.lendingBalances) {
      const amount = account.isLeft ? leftAmount : -leftAmount;
      if (amount !== 0n) claims.push([tokenId, amount]);
    }
  }
  return claims;
}

/**
 * Desk, Sovereignty and Manage show the whole wallet, including signed loans and savings.
 * `net` aggregates per-token `bigint` balances exactly like Home, while `owed` and `unsecured`
 * accumulate per Account (never netting a deposit at one Hub against a loan at another),
 * guaranteeing `0 <= positiveSavingsUsd <= unsecured`.
 */
export function walletPositionUsd(
  wallet: LendingWallet & { usd: Pick<WalletView['usd'], 'net' | 'owed' | 'risk'> },
  usdOf: (tokenId: number, amount: bigint) => number,
) {
  let { net, owed, risk: unsecured } = wallet.usd;
  for (const [tokenId, amount] of walletLendingBalance(wallet)) {
    net += usdOf(tokenId, amount);
  }
  for (const [tokenId, amount] of walletLendingClaims(wallet)) {
    const value = usdOf(tokenId, amount);
    if (amount < 0n) owed -= value;
    else unsecured += value;
  }
  return { net, owed, unsecured };
}

/**
 * Exact sum of positive savings claims across Accounts without cross-account loan netting
 * and without float subtraction (`position.unsecured - totals.risk`).
 */
export function positiveSavingsUsd(
  wallet: LendingWallet,
  usdOf: (tokenId: number, amount: bigint) => number,
): number {
  let total = 0;
  for (const [tokenId, amount] of walletLendingClaims(wallet)) {
    if (amount > 0n) total += usdOf(tokenId, amount);
  }
  return total;
}
