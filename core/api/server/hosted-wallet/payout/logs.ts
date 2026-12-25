import type { JsonRpcProvider, Log, TransactionResponse } from 'ethers';
import { holdJourney } from '../journey/market';

const pageSize = 10;
type Page = { fromBlock: number; toBlock: number };

// Only a transaction sent by this EOA can match the payout. Its confirmed
// nonce advances even on a revert. Equal nonces exclude every block between
// the two observations. Keep both sides of a split when both contain sends,
// otherwise a second cover in an earlier page could escape conflict checks.
export function* payoutLogPages(first: number, head: number, confirmed: number, certified?: number): Generator<number, Page[], number> {
  if (![first, head, confirmed].every(n => Number.isSafeInteger(n) && n >= 0) || first > head)
    return holdJourney('HOSTED_PAYOUT_LOG_RANGE_INVALID');
  const pages: Page[] = [];
  let end = head;
  // The certified J height often matches the last send. It is a search
  // hint only. A newer send must still be found even if the J cursor lags.
  if (confirmed && certified !== undefined && Number.isSafeInteger(certified) && certified >= first && certified < head) {
    const atCursor = yield certified;
    if (!Number.isSafeInteger(atCursor) || atCursor < 0 || atCursor > confirmed)
      return holdJourney('HOSTED_PAYOUT_LOG_NONCE_CHANGED');
    if (atCursor === confirmed) end = certified;
  }
  let width = pageSize;
  while (end >= first && confirmed > 0) {
    const start = Math.max(first, end - width + 1);
    const before = start === first ? 0 : yield start - 1;
    if (!Number.isSafeInteger(before) || before < 0 || before > confirmed)
      return holdJourney('HOSTED_PAYOUT_LOG_NONCE_CHANGED');
    if (before !== confirmed && end - start >= pageSize) {
      width = Math.max(pageSize, Math.floor(width / 2));
      continue;
    }
    if (before !== confirmed) pages.push({ fromBlock: start, toBlock: end });
    confirmed = before;
    end = start - 1;
    width *= 2;
  }
  return pages.reverse();
}

export async function readPayoutLogs(
  provider: JsonRpcProvider, payer: string, address: string, topics: string[], first: number, certified: number,
) {
  const head = await provider.getBlock('latest');
  if (!head?.hash) return holdJourney('HOSTED_PAYOUT_LOG_HEAD_UNAVAILABLE');
  const nonce = (height: number) => provider.getTransactionCount(payer, height);
  const pages = payoutLogPages(first, head.number, await nonce(head.number), certified);
  let cursor = pages.next();
  while (!cursor.done) cursor = pages.next(await nonce(cursor.value));
  const logs: Log[] = [];
  for (const page of cursor.value) {
    const found = await provider.getLogs({ address, topics, ...page });
    if (found.some(log => log.removed || log.blockNumber < page.fromBlock || log.blockNumber > page.toBlock))
      return holdJourney('HOSTED_PAYOUT_LOG_OUTSIDE_RANGE');
    logs.push(...found);
  }
  if ((await provider.getBlock(head.number))?.hash !== head.hash)
    return holdJourney('HOSTED_PAYOUT_LOG_HEAD_CHANGED');
  return logs;
}

export async function readMinedWithdrawal(
  provider: JsonRpcProvider, wallet: string, tx: TransactionResponse, blockNumber: number,
) {
  // The WAL binds this transaction hash to its original payer and nonce. A
  // later transaction by the same wallet cannot invalidate that mined slot.
  const [receipt, block] = await Promise.all([
    provider.getTransactionReceipt(tx.hash),
    provider.getBlock(blockNumber),
  ]);
  if (!receipt || receipt.hash !== tx.hash || receipt.status !== 1 || receipt.from.toLowerCase() !== wallet ||
      receipt.blockNumber !== blockNumber || receipt.blockHash !== tx.blockHash || !block ||
      block.hash !== receipt.blockHash || block.transactions[receipt.index] !== tx.hash) {
    return holdJourney('HOSTED_PAYOUT_WITHDRAWAL_RECEIPT_INVALID');
  }
  return receipt;
}
