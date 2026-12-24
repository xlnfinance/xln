import { formatUnits, parseUnits } from 'ethers';
import type { CliSession } from '../session';

type ListedToken = { symbol: string; decimals: number };

/**
 * A token id means something only inside its own Depository. The Runtime keeps the list that the chain proved, and the
 * watcher adds what is listed later. The built-in catalogue names other tokens under the same ids.
 */
const findToken = (session: Pick<CliSession, 'env' | 'jurisdictionName'>, tokenId: number): ListedToken | undefined =>
  session.env.state.jReplicas.get(session.jurisdictionName)?.tokenRegistry?.find(token => token.tokenId === tokenId);

export const requireToken = (session: Pick<CliSession, 'env' | 'jurisdictionName'>, tokenId: number): ListedToken => {
  const token = findToken(session, tokenId);
  if (!token) throw new Error(`Token #${tokenId} is not listed on ${session.jurisdictionName}.`);
  return token;
};

/** Money of a token that the network does not list is shown as it is signed, without a guess where the point goes. */
export const formatAmount = (session: Pick<CliSession, 'env' | 'jurisdictionName'>, amount: bigint, tokenId: number): string => {
  const token = findToken(session, tokenId);
  return token ? `${formatUnits(amount, token.decimals)} ${token.symbol}` : `${amount} base units of token #${tokenId}`;
};

export const tokenSymbol = (session: Pick<CliSession, 'env' | 'jurisdictionName'>, tokenId: number): string =>
  findToken(session, tokenId)?.symbol ?? `#${tokenId}`;

/** `12.5` is in whole tokens, `12500000n` in base units. */
export const parseAmount = (session: Pick<CliSession, 'env' | 'jurisdictionName'>, raw: string, tokenId: number): bigint => {
  const text = String(raw || '').trim();
  if (!text) throw new Error('Amount is required');
  const { decimals } = requireToken(session, tokenId);
  if (/^\d+n$/.test(text)) return BigInt(text.slice(0, -1));
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error(`Invalid amount: ${text}`);
  return parseUnits(text, decimals);
};
