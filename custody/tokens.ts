import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TOKENS } from '../core/jurisdiction/machine/config/default-tokens';

/** Upper bound for XLN Jurisdiction token IDs; native ledger assets start at 10001. */
export const MAX_XLN_TOKEN_ID = 10_000;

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

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const validateRegistryObject = (parsed: unknown, sourcePath: string): JurisdictionTokenRegistry => {
  if (!isPlainRecord(parsed)) {
    throw new Error(`CUSTODY_JURISDICTIONS_FILE_INVALID:${sourcePath}`);
  }
  const jurisdictions = parsed['jurisdictions'];
  if (jurisdictions !== undefined && !isPlainRecord(jurisdictions)) {
    throw new Error(`CUSTODY_JURISDICTIONS_FILE_INVALID:${sourcePath}`);
  }
  return parsed as JurisdictionTokenRegistry;
};

export const loadJurisdictionRegistry = (explicitPath?: string): JurisdictionTokenRegistry | undefined => {
  const overridePath = (explicitPath ?? process.env['XLN_JURISDICTIONS_PATH'] ?? '').trim();
  if (overridePath) {
    if (!existsSync(overridePath)) {
      throw new Error(`CUSTODY_JURISDICTIONS_FILE_MISSING:${overridePath}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(overridePath, 'utf8'));
    } catch {
      throw new Error(`CUSTODY_JURISDICTIONS_FILE_INVALID:${overridePath}`);
    }
    return validateRegistryObject(parsed, overridePath);
  }
  const registryPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'jurisdictions', 'jurisdictions.json');
  if (!existsSync(registryPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch {
    throw new Error(`CUSTODY_JURISDICTIONS_FILE_INVALID:${registryPath}`);
  }
  return validateRegistryObject(parsed, registryPath);
};

const requireValidXlnTokenId = (value: unknown, context: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`CUSTODY_TOKEN_ID_INVALID:${context}:${String(value)}`);
  }
  if (value > MAX_XLN_TOKEN_ID) {
    throw new Error(`CUSTODY_TOKEN_ID_COLLIDES_NATIVE:${context}:${value}`);
  }
  return value;
};

/**
 * Resolve canonical Custody token IDs from `jurisdictions/jurisdictions.json`.
 *
 * When a Jurisdiction declares an explicit `tokens` map, every Custody default
 * symbol must be registered there with a valid unique tokenId in
 * `1..MAX_XLN_TOKEN_ID` and matching decimals. Missing symbols fail loudly
 * instead of guessing unconfirmed on-chain token IDs.
 */
export const resolveCustodyTokens = (
  jurisdictionKey: string | undefined,
  registry: JurisdictionTokenRegistry | undefined,
): CustodyToken[] => {
  const rawTokens = jurisdictionKey ? registry?.jurisdictions?.[jurisdictionKey]?.tokens : undefined;
  if (rawTokens !== undefined && !isPlainRecord(rawTokens)) {
    throw new Error(`CUSTODY_TOKEN_MAP_INVALID:${jurisdictionKey}`);
  }
  const remoteTokens = rawTokens;
  if (!remoteTokens) {
    return DEFAULT_TOKENS.map((token, index) => ({
      tokenId: index + 1,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      accent: ACCENTS[index] ?? '#334155',
    }));
  }

  // Validate every entry declared in jurisdictions.json (including non-default symbols
  // such as WBTC or DAI) so no duplicate ID or native-asset collision can pass silently.
  const used = new Set<number>();
  for (const [symbol, remote] of Object.entries(remoteTokens)) {
    if (!remote || remote.tokenId === undefined) continue;
    const id = requireValidXlnTokenId(remote.tokenId, `${jurisdictionKey}:${symbol}`);
    if (used.has(id)) {
      throw new Error(`CUSTODY_TOKEN_ID_DUPLICATE:${jurisdictionKey}:${symbol}:${id}`);
    }
    used.add(id);
  }

  return DEFAULT_TOKENS.map((token, index) => {
    const remote = remoteTokens[token.symbol];
    if (!remote || remote.tokenId === undefined) {
      throw new Error(`CUSTODY_TOKEN_UNREGISTERED:${jurisdictionKey}:${token.symbol}`);
    }
    if (remote.decimals !== token.decimals) {
      throw new Error(
        `CUSTODY_TOKEN_DECIMALS_MISMATCH:${jurisdictionKey}:${token.symbol}:expected=${token.decimals}:chain=${String(remote.decimals)}`,
      );
    }
    const tokenId = requireValidXlnTokenId(remote.tokenId, `${jurisdictionKey}:${token.symbol}`);
    return {
      tokenId,
      symbol: token.symbol,
      name: token.name,
      decimals: token.decimals,
      accent: ACCENTS[index] ?? '#334155',
    };
  });
};
