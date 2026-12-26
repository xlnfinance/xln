import { DEFAULT_TOKENS } from '../core/jurisdiction/machine/config/default-tokens';

export type CustodyToken = Readonly<{
  tokenId: number;
  symbol: string;
  name: string;
  decimals: number;
  accent: string;
}>;

type RegistryTokenEntry = Readonly<{
  tokenId?: unknown;
  symbol?: unknown;
  decimals?: unknown;
}>;

export type JurisdictionTokenRegistry = Readonly<{
  jurisdictions?: Readonly<Record<string, Readonly<{
    tokens?: Readonly<Record<string, RegistryTokenEntry>>;
  }>>>;
}>;

const ACCENTS = ['#0f766e', '#2563eb', '#b45309'] as const;

const requirePositiveSafeInteger = (value: unknown, context: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`CUSTODY_TOKEN_ID_INVALID:${context}:${String(value)}`);
  }
  return value;
};

/**
 * Resolve canonical Custody token IDs from `jurisdictions/jurisdictions.json`.
 *
 * Deployed public testnet Jurisdictions may assign different tokenIds than
 * local defaults (e.g. `1=USDT, 2=WETH, 3=USDC` on `tempo-moderato` vs local
 * `1=USDC, 2=WETH, 3=USDT`). Pass 1 honors every registry-assigned tokenId for
 * known Custody symbols; pass 2 keeps default IDs where still unused; pass 3
 * assigns the lowest remaining positive integer so no duplicate ID can arise.
 */
export const resolveCustodyTokens = (
  jurisdictionKey: string | undefined,
  registry: JurisdictionTokenRegistry | undefined,
): CustodyToken[] => {
  const remoteTokens = jurisdictionKey ? registry?.jurisdictions?.[jurisdictionKey]?.tokens : undefined;
  const assigned = new Array<number | undefined>(DEFAULT_TOKENS.length);
  const used = new Set<number>();

  // Reserve every tokenId declared in jurisdictions.json (including non-default symbols
  // such as WBTC or DAI) so displaced Custody symbols can never collide with an on-chain token.
  for (const [symbol, remote] of Object.entries(remoteTokens ?? {})) {
    if (remote.tokenId === undefined) continue;
    const id = requirePositiveSafeInteger(remote.tokenId, `${jurisdictionKey}:${symbol}`);
    if (used.has(id)) {
      throw new Error(`CUSTODY_TOKEN_ID_DUPLICATE:${jurisdictionKey}:${symbol}:${id}`);
    }
    used.add(id);
  }

  // Pass 1: honor authoritative tokenIds for Custody's default symbols.
  for (let index = 0; index < DEFAULT_TOKENS.length; index += 1) {
    const token = DEFAULT_TOKENS[index];
    if (!token) continue;
    const remote = remoteTokens?.[token.symbol];
    if (!remote) continue;
    if (remote.decimals !== undefined && remote.decimals !== token.decimals) {
      throw new Error(
        `CUSTODY_TOKEN_DECIMALS_MISMATCH:${jurisdictionKey}:${token.symbol}:expected=${token.decimals}:chain=${String(remote.decimals)}`,
      );
    }
    if (remote.tokenId === undefined) continue;
    assigned[index] = requirePositiveSafeInteger(remote.tokenId, `${jurisdictionKey}:${token.symbol}`);
  }

  // Pass 2: preserve default sequential ID when still free.
  for (let index = 0; index < DEFAULT_TOKENS.length; index += 1) {
    if (assigned[index] !== undefined) continue;
    const candidate = index + 1;
    if (used.has(candidate)) continue;
    assigned[index] = candidate;
    used.add(candidate);
  }

  // Pass 3: fill any displaced tokens with the lowest unused positive ID.
  let nextId = 1;
  return DEFAULT_TOKENS.map((token, index) => {
    let tokenId = assigned[index];
    if (tokenId === undefined) {
      while (used.has(nextId)) nextId += 1;
      tokenId = nextId;
      used.add(tokenId);
    }
    return {
      tokenId,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      accent: ACCENTS[index] ?? '#334155',
    };
  });
};
