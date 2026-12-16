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

/** Desk and Manage show the whole wallet, including signed loans and savings. */
export function walletPositionUsd(
  wallet: LendingWallet & { usd: Pick<WalletView['usd'], 'net' | 'owed'> },
  usdOf: (tokenId: number, amount: bigint) => number,
) {
  let { net, owed } = wallet.usd;
  for (const [tokenId, amount] of walletLendingBalance(wallet)) {
    const value = usdOf(tokenId, amount);
    net += value;
    if (amount < 0n) owed -= value;
  }
  return { net, owed };
}
