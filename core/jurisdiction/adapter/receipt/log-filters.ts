import { ethers } from 'ethers';
import type { CanonicalRpcLog } from '../../machine/receipt-codec';

export const transferTopic = ethers.id('Transfer(address,address,uint256)');
export const approvalTopic = ethers.id('Approval(address,address,uint256)');

export type LogFilter = {
  fromBlock: string;
  toBlock: string;
  address: string[];
  topics?: (string | string[] | null)[];
};

export type WalletFilter = { tokens: string[]; owners: string[] };

export const watcherLogFilters = (
  addresses: ReadonlySet<string>,
  from: number,
  to: number,
  wallet?: WalletFilter,
): LogFilter[] => {
  const bounds = { fromBlock: ethers.toQuantity(from), toBlock: ethers.toQuantity(to) };
  const tokens = new Set(wallet?.tokens.map(address => address.toLowerCase()));
  const stack = [...addresses].filter(address => !tokens.has(address));
  if (!stack.length) throw new Error('J_LOG_STACK_ADDRESS_MISSING');
  const filters: LogFilter[] = [{ ...bounds, address: stack }];
  if (tokens.size && wallet?.owners.length) {
    const owners = wallet.owners.map(owner => ethers.zeroPadValue(owner, 32).toLowerCase());
    filters.push(
      { ...bounds, address: [...tokens], topics: [[transferTopic, approvalTopic], owners] },
      { ...bounds, address: [...tokens], topics: [transferTopic, null, owners] },
    );
  }
  return filters;
};

export const matchesLogFilter = (log: CanonicalRpcLog, filter: LogFilter): boolean =>
  filter.address.includes(ethers.getAddress(log.address).toLowerCase()) &&
  (!filter.topics || filter.topics.every((constraint, index) => {
    const actual = log.topics[index]?.toLowerCase();
    return actual !== undefined && (constraint === null ||
      (Array.isArray(constraint) ? constraint.includes(actual) : constraint === actual));
  }));
