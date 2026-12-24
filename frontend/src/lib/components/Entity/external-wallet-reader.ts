import { isAddress, ZeroAddress } from 'ethers';
import type { JAdapter, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import { safeParse } from '@xln/core/protocol/serialization';
import { WalletSnapshotSourceAdvancedError } from '@xln/core/jurisdiction/adapter/rpc/wallet/snapshot-source';
import { isUnknownRecord, requireBigInt } from '#lib/utils/boundary/index.ts';
import type { EntityReplica } from '#lib/types/ui.ts';
import { readJsonResponse } from './account/account-faucet';
import type { ExternalToken } from './assets/entity-asset-catalog';
import {
  assertExternalSnapshotCount,
  decodeExternalWalletSnapshotResponse,
  normalizeOptionalTokenId,
  readExternalWalletSnapshotSource,
  requireExternalSnapshotBigInt,
  type ExternalAllowanceRead,
  type ExternalWalletReadResult,
} from './assets/external-wallet-snapshot';

/** Longer than a node waits for its chain, so that the person reads its answer and not a time-out. */
const REQUEST_TIMEOUT_MS = 20_000;
type ExternalWalletState = EntityReplica['state']['externalWallet'];

const normalizeOptionalTokenType = (value: unknown): 0 | 1 | 2 | undefined => {
  if (value === undefined) return undefined;
  if (value === 0 || value === 1 || value === 2) return value;
  throw new Error(`TOKEN_CATALOG_TYPE_INVALID:${String(value)}`);
};

const normalizeOptionalExternalTokenId = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  let tokenId: bigint;
  try {
    tokenId = typeof value === 'bigint' ? value : BigInt(String(value));
  } catch {
    throw new Error(`TOKEN_CATALOG_EXTERNAL_ID_INVALID:${String(value)}`);
  }
  if (tokenId < 0n) throw new Error(`TOKEN_CATALOG_EXTERNAL_ID_INVALID:${String(value)}`);
  return tokenId.toString();
};

function parseStrictTokenDecimals(value: unknown, context: string, allowBigInt = false): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 255) return value;
  if (allowBigInt && typeof value === 'bigint' && value >= 0n && value <= 255n) return Number(value);
  if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 255) return parsed;
  }
  throw new Error(`TOKEN_CATALOG_DECIMALS_INVALID:${context}:${String(value)}`);
}

function parseStrictPositiveTokenId(value: unknown, context: string, allowBigInt = false): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (allowBigInt && typeof value === 'bigint' && value >= 1n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  throw new Error(`TOKEN_CATALOG_TOKEN_ID_INVALID:${context}:${String(value)}`);
}

function assertRawJsonIntegerFields(raw: string): void {
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== '"') {
      index += 1;
      continue;
    }
    const keyStart = index + 1;
    let keyEnd = keyStart;
    while (keyEnd < raw.length && raw[keyEnd] !== '"') {
      keyEnd += raw[keyEnd] === '\\' ? 2 : 1;
    }
    let key = '';
    try {
      const decodedKey: unknown = JSON.parse(raw.slice(index, keyEnd + 1));
      if (typeof decodedKey === 'string') key = decodedKey;
    } catch {
      key = '';
    }
    index = keyEnd + 1;
    if (key !== 'tokenId' && key !== 'decimals') continue;
    let cursor = index;
    while (cursor < raw.length && /\s/.test(raw[cursor] ?? '')) cursor += 1;
    if (raw[cursor] !== ':') continue;
    cursor += 1;
    while (cursor < raw.length && /\s/.test(raw[cursor] ?? '')) cursor += 1;
    const ch = raw[cursor] ?? '';
    if (ch !== '-' && (ch < '0' || ch > '9')) continue;
    let end = cursor;
    while (end < raw.length && !/[\s,}\]]/.test(raw[end] ?? '')) end += 1;
    const lexeme = raw.slice(cursor, end);
    if (!/^(?:0|[1-9]\d*)$/.test(lexeme)) {
      throw new Error(
        key === 'tokenId' ? `TOKEN_CATALOG_TOKEN_ID_INVALID:raw:${lexeme}` : `TOKEN_CATALOG_DECIMALS_INVALID:raw:${lexeme}`,
      );
    }
    index = end;
  }
}

function cloneTokenCatalog(tokens: ExternalToken[]): ExternalToken[] {
  return tokens.map(token => ({ ...token, balance: 0n }));
}

/**
 * Token addresses of the chain this Entity lives on. The list of another chain
 * would send a deposit to a contract that does not exist there.
 */
export async function readExternalTokenCatalog(
  jadapter: Pick<JAdapter, 'getTokenRegistry'> | null, apiBase: string, entityId: string,
): Promise<ExternalToken[]> {
  return jadapter
    ? (await jadapter.getTokenRegistry()).map(token => ({ ...token, externalTokenId: token.externalTokenId.toString(), balance: 0n }))
    : fetchExternalTokenCatalog(apiBase, entityId);
}

/** Keeps immutable token metadata cached while returning fresh balance holders to callers. */
export function createExternalTokenCatalogLoader() {
  let cacheKey = '';
  let cache: ExternalToken[] | null = null;

  return async function getTokenList(
    runtimeId: string,
    jurisdiction: string,
    fetchCatalog: () => Promise<ExternalToken[]>,
  ): Promise<ExternalToken[]> {
    const nextKey = `${runtimeId}|${jurisdiction}`;
    if (nextKey === cacheKey && cache) return cloneTokenCatalog(cache);

    const tokens = await fetchCatalog();
    if (!tokens.length) throw new Error('TOKEN_CATALOG_UNAVAILABLE:empty catalog');
    cacheKey = nextKey;
    cache = cloneTokenCatalog(tokens);
    return cloneTokenCatalog(cache);
  };
}

export function resolveExternalWalletSpender(
  jadapter: JAdapter | null | undefined,
  jurisdictionName: string,
  jurisdictions: unknown[],
): string {
  const adapterDepository = String(jadapter?.addresses?.depository || '').trim();
  if (isAddress(adapterDepository) && adapterDepository !== ZeroAddress) return adapterDepository;
  const normalizedName = String(jurisdictionName || '')
    .trim()
    .toLowerCase();
  for (const jurisdiction of jurisdictions) {
    const record = jurisdiction as { name?: unknown; depositoryAddress?: unknown };
    const name = String(record.name || '')
      .trim()
      .toLowerCase();
    if (normalizedName && name && name !== normalizedName) continue;
    const depository = String(record.depositoryAddress || '').trim();
    if (isAddress(depository) && depository !== ZeroAddress) return depository;
  }
  return '';
}

export function buildOnchainReserves(
  reserves: Map<number | string, bigint> | undefined,
  tokens: ExternalToken[],
): Map<number, bigint> {
  const next = new Map<number, bigint>();
  const catalogTokenIds = tokens
    .map(token => token.tokenId)
    .filter((id): id is number => typeof id === 'number' && id > 0);
  for (const tokenId of catalogTokenIds.length > 0 ? catalogTokenIds : [1, 2, 3]) next.set(tokenId, 0n);
  if (!reserves || typeof reserves.entries !== 'function') return next;
  for (const [tokenId, amount] of reserves.entries()) {
    const numericId = Number(tokenId);
    if (!Number.isNaN(numericId)) next.set(numericId, amount);
  }
  return next;
}

export type VerifiedTokenMeta = Readonly<{
  tokenId: number;
  symbol: string;
  decimals: number;
}>;

export type EntityTokenCatalogReader = {
  getEntityJAdapter?: (
    env: RuntimeReplica,
    entityId: string,
    signerId?: string,
  ) => { getTokenRegistry: () => Promise<Array<{ tokenId: number | bigint; symbol: string; decimals: number }>> } | null;
};

/**
 * Loads Depository-verified token decimals/symbols using the local embedded
 * JAdapter when a local RuntimeReplica exists, falling back to the remote hub
 * `/api/tokens` catalog only when no embedded RuntimeReplica is attached.
 */
export async function loadEntityTokenCatalog(input: {
  env: RuntimeReplica | null | undefined;
  xln: EntityTokenCatalogReader | null | undefined;
  entityId: string;
  signerId?: string | null;
  apiBase: string | (() => string);
}): Promise<VerifiedTokenMeta[]> {
  if (input.env) {
    if (!input.xln?.getEntityJAdapter) {
      throw new Error(`TOKEN_CATALOG_LOCAL_READER_UNAVAILABLE:${input.entityId}`);
    }
    const jadapter = input.xln.getEntityJAdapter(input.env, input.entityId, input.signerId || undefined);
    if (!jadapter) {
      throw new Error(`TOKEN_CATALOG_ADAPTER_UNAVAILABLE:${input.entityId}`);
    }
    const registry = await jadapter.getTokenRegistry();
    return registry.map((token, index) => {
      const tokenId = parseStrictPositiveTokenId(token.tokenId, String(index), true);
      const symbol = typeof token.symbol === 'string' ? token.symbol.trim() : '';
      if (!symbol) throw new Error(`TOKEN_CATALOG_SYMBOL_INVALID:${tokenId}`);
      const decimals = parseStrictTokenDecimals(token.decimals, String(tokenId), true);
      return { tokenId, symbol, decimals };
    });
  }
  const base = typeof input.apiBase === 'function' ? input.apiBase() : input.apiBase;
  const tokens = await fetchExternalTokenCatalog(base, input.entityId);
  return tokens.flatMap(token =>
    typeof token.tokenId === 'number'
      ? [{ tokenId: token.tokenId, symbol: token.symbol, decimals: token.decimals }]
      : [],
  );
}

export async function fetchExternalTokenCatalog(apiBase: string, entityId?: string): Promise<ExternalToken[]> {
  const url = new URL('/api/tokens', apiBase);
  if (entityId) url.searchParams.set('entityId', entityId);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await response.text();
  assertRawJsonIntegerFields(raw);
  const decoded = safeParse(raw);
  if (!isUnknownRecord(decoded)) {
    throw new Error('TOKEN_CATALOG_RESPONSE_INVALID:expected-object');
  }
  const data = decoded;
  if (!response.ok) {
    throw new Error(typeof data['error'] === 'string' ? data['error'] : `Token catalog failed (${response.status})`);
  }
  if (!Array.isArray(data['tokens'])) throw new Error('TOKEN_CATALOG_RESPONSE_INVALID:tokens');
  return data['tokens'].map((value, index) => {
    if (!isUnknownRecord(value)) {
      throw new Error(`TOKEN_CATALOG_ENTRY_INVALID:${index}:expected-object`);
    }
    const token = value;
    const symbol = typeof token['symbol'] === 'string' ? token['symbol'].trim() : '';
    const address = typeof token['address'] === 'string' ? token['address'].trim() : '';
    const strictTokenId = parseStrictPositiveTokenId(token['tokenId'], String(index), false);
    const tokenId = normalizeOptionalTokenId(strictTokenId);
    const tokenType = normalizeOptionalTokenType(token['tokenType']);
    const externalTokenId = normalizeOptionalExternalTokenId(token['externalTokenId']);
    if (!symbol) throw new Error(`TOKEN_CATALOG_SYMBOL_INVALID:${index}`);
    if (!isAddress(address) || address === ZeroAddress) throw new Error(`TOKEN_CATALOG_ADDRESS_INVALID:${index}`);
    if (tokenId !== strictTokenId || !Number.isSafeInteger(tokenId) || tokenId < 1) {
      throw new Error(`TOKEN_CATALOG_TOKEN_ID_INVALID:${index}`);
    }
    const decimals = parseStrictTokenDecimals(token['decimals'], String(tokenId), false);
    if (tokenType === undefined || externalTokenId === undefined) {
      throw new Error(`TOKEN_CATALOG_ASSET_CLASS_MISSING:${tokenId}`);
    }
    return {
      symbol,
      address,
      balance: 0n,
      decimals,
      tokenId,
      tokenType,
      externalTokenId,
    };
  });
}

/** Company shares (ERC-1155) live in reserves only. An ERC-20 read of their contract reverts. */
export const isExternalCoin = (token: ExternalToken): boolean => !token.tokenType;

export function readExternalWalletState(
  externalWallet: ExternalWalletState,
  tokenList: ExternalToken[],
  owner: string,
  allowanceReads: ExternalAllowanceRead[],
): ExternalWalletReadResult | null {
  if (!externalWallet) return null;
  const ownerKey = String(owner || '')
    .trim()
    .toLowerCase();
  const balancesByToken = externalWallet.balances?.get?.(ownerKey);
  if (!balancesByToken) return null;
  const nativeRecord = balancesByToken.get(ZeroAddress.toLowerCase());
  if (!nativeRecord) return null;
  const balances = tokenList.map(token =>
    isExternalCoin(token) ? balancesByToken.get(token.address.trim().toLowerCase())?.balance ?? null : 0n,
  );
  if (balances.some(balance => balance === null)) return null;
  const allowancesBySpender = externalWallet.allowances?.get?.(ownerKey);
  const allowanceValues = allowanceReads.map(read => {
    const key = `${String(read.tokenAddress || '')
      .trim()
      .toLowerCase()}:${String(read.spender || '')
      .trim()
      .toLowerCase()}`;
    return allowancesBySpender?.get(key)?.allowance ?? null;
  });
  if (allowanceValues.some(allowance => allowance === null)) return null;
  const sourceHeights = [
    Number(nativeRecord.jHeight ?? 0),
    ...[...balancesByToken.values()].map(record => Number(record?.jHeight ?? 0)),
    ...[...(allowancesBySpender?.values?.() ?? [])].map(record => Number(record?.jHeight ?? 0)),
  ].filter(height => Number.isFinite(height) && height > 0);
  const sourceHeight = sourceHeights.length > 0 ? Math.max(...sourceHeights) : undefined;
  return {
    nativeBalance: nativeRecord.balance ?? 0n,
    balances: balances as bigint[],
    allowanceValues: allowanceValues as bigint[],
    ...(sourceHeight !== undefined ? { sourceHeight } : {}),
  };
}

export function isExternalWalletSnapshotTransportFailure(message: string): boolean {
  const normalized = message.toLowerCase();
  return ['failed to fetch', 'load failed', 'networkerror', 'network error', 'timeout'].some(fragment =>
    normalized.includes(fragment),
  );
}

export async function requestExternalWalletSnapshot(
  apiBase: string,
  entityId: string,
  owner: string,
  tokenList: ExternalToken[],
  allowanceReads: ExternalAllowanceRead[],
  jadapter?: JAdapter | null,
): Promise<ExternalWalletReadResult | null> {
  const tokenAddresses = tokenList.filter(isExternalCoin).map(token => token.address).filter(address => isAddress(address));
  if (jadapter?.readWalletSnapshot && jadapter.provider) {
    const source = await readExternalWalletSnapshotSource(jadapter);
    const snapshot = await jadapter.readWalletSnapshot({
      owner,
      tokenAddresses,
      allowances: allowanceReads,
      includeNativeBalance: true,
      blockTag: source.sourceHeight,
    });
    assertExternalSnapshotCount(snapshot.tokenBalances, tokenAddresses.length, 'tokenBalances');
    assertExternalSnapshotCount(snapshot.allowances, allowanceReads.length, 'allowances');
    const nativeBalance = requireExternalSnapshotBigInt(snapshot.nativeBalance, 'nativeBalance');
    const tokenErrors = new Map(
      (snapshot.tokenErrors ?? []).map(entry => [
        String(entry.tokenAddress || '')
          .trim()
          .toLowerCase(),
        String(entry.error || 'EXTERNAL_WALLET_SNAPSHOT_TOKEN_READ_FAILED'),
      ]),
    );
    const allowanceErrors = new Map(
      (snapshot.allowanceErrors ?? []).map(entry => [
        `${String(entry.tokenAddress || '')
          .trim()
          .toLowerCase()}:${String(entry.spender || '')
          .trim()
          .toLowerCase()}`,
        String(entry.error || 'EXTERNAL_WALLET_SNAPSHOT_ALLOWANCE_READ_FAILED'),
      ]),
    );
    const tokenBalances = tokenAddresses.map((tokenAddress, index) => {
      const normalizedAddress = tokenAddress.trim().toLowerCase();
      const token = tokenList.find(candidate => candidate.address.trim().toLowerCase() === normalizedAddress);
      const error = tokenErrors.get(normalizedAddress);
      return {
        tokenAddress: normalizedAddress,
        ...(typeof token?.tokenId === 'number' ? { tokenId: token.tokenId } : {}),
        balance: requireExternalSnapshotBigInt(
          snapshot.tokenBalances[index],
          `tokenBalance:${tokenAddress}`,
        ).toString(),
        ...(error ? { error } : {}),
      };
    });
    const allowances = allowanceReads.map((entry, index) => {
      const tokenAddress = entry.tokenAddress.trim().toLowerCase();
      const spender = entry.spender.trim().toLowerCase();
      const error = allowanceErrors.get(`${tokenAddress}:${spender}`);
      return {
        tokenAddress,
        spender,
        allowance: requireExternalSnapshotBigInt(
          snapshot.allowances[index],
          `allowance:${entry.tokenAddress}:${entry.spender}`,
        ).toString(),
        ...(error ? { error } : {}),
      };
    });
    const balanceByToken = new Map(tokenBalances.map(entry => [entry.tokenAddress, BigInt(entry.balance)]));
    const allowanceByKey = new Map(
      allowances.map(entry => [`${entry.tokenAddress}:${entry.spender}`, BigInt(entry.allowance)]),
    );
    return {
      nativeBalance,
      balances: tokenList.map(token => balanceByToken.get(token.address.trim().toLowerCase()) ?? 0n),
      allowanceValues: allowanceReads.map(
        read =>
          allowanceByKey.get(`${read.tokenAddress.trim().toLowerCase()}:${read.spender.trim().toLowerCase()}`) ?? 0n,
      ),
      ...source,
      ...(snapshot.tokenErrors?.length ? { tokenErrors: snapshot.tokenErrors } : {}),
      ...(snapshot.allowanceErrors?.length ? { allowanceErrors: snapshot.allowanceErrors } : {}),
    };
  }

  const response = await fetch(`${apiBase}/api/external-wallet/snapshot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: JSON.stringify({ entityId, owner, tokenAddresses, allowances: allowanceReads }),
  });
  const rawData = await readJsonResponse(response);
  const data = rawData === null ? null : decodeExternalWalletSnapshotResponse(rawData);
  if (!response.ok || !data?.success) {
    if (response.status === 409 && data?.sourceAdvance) {
      throw new WalletSnapshotSourceAdvancedError(data.sourceAdvance.previousHeight, data.sourceAdvance.currentHeight);
    }
    throw new Error(data?.error || `External wallet snapshot failed (${response.status})`);
  }
  const tokenErrors = [
    ...(data.tokenErrors ?? []),
    ...(data.tokenBalances ?? []).filter(entry => entry.error),
  ];
  const allowanceErrors = [
    ...(data.allowanceErrors ?? []),
    ...(data.allowances ?? []).filter(entry => entry.error),
  ];
  const normalize = (value: string | undefined): string => String(value ?? '').trim().toLowerCase();
  const balances = tokenList.map(token => {
    if (!isExternalCoin(token)) return 0n;
    const address = normalize(token.address);
    if (tokenErrors.some(entry => normalize(entry.tokenAddress) === address)) return 0n;
    const entry = data.tokenBalances?.find(item => normalize(item.tokenAddress) === address);
    return requireBigInt(entry?.balance, `tokenBalance:${address}`);
  });
  const allowanceValues = allowanceReads.map(read => {
    const matches = (entry: { tokenAddress?: string; spender?: string }) =>
      normalize(entry.tokenAddress) === normalize(read.tokenAddress) && normalize(entry.spender) === normalize(read.spender);
    if (allowanceErrors.some(matches)) return 0n;
    return requireBigInt(data.allowances?.find(matches)?.allowance, `allowance:${read.tokenAddress}:${read.spender}`);
  });
  return {
    nativeBalance: requireBigInt(data.nativeBalance, 'nativeBalance'),
    balances,
    allowanceValues,
    ...(data.sourceHeight !== undefined || data.blockNumber !== undefined
      ? { sourceHeight: Number(data.sourceHeight ?? data.blockNumber) }
      : {}),
    ...((data.sourceHash ?? data.blockHash) ? { sourceHash: String(data.sourceHash ?? data.blockHash) } : {}),
    ...(data.finalityDepth !== undefined ? { finalityDepth: Number(data.finalityDepth) } : {}),
    ...(data.headBlockNumber !== undefined ? { headBlockNumber: Number(data.headBlockNumber) } : {}),
    ...(tokenErrors.length
      ? {
          tokenErrors: tokenErrors.map(entry => ({
            tokenAddress: String(entry.tokenAddress || '')
              .trim()
              .toLowerCase(),
            error: String(entry.error || 'EXTERNAL_WALLET_SNAPSHOT_TOKEN_READ_FAILED'),
          })),
        }
      : {}),
    ...(allowanceErrors.length
      ? {
          allowanceErrors: allowanceErrors.map(entry => ({
            tokenAddress: String(entry.tokenAddress || '')
              .trim()
              .toLowerCase(),
            spender: String(entry.spender || '')
              .trim()
              .toLowerCase(),
            error: String(entry.error || 'EXTERNAL_WALLET_SNAPSHOT_ALLOWANCE_READ_FAILED'),
          })),
        }
      : {}),
  };
}

export function buildExternalWalletStateSyncSignature(externalWallet: ExternalWalletState, owner: string): string {
  const ownerKey = owner.trim().toLowerCase();
  if (!ownerKey || !externalWallet) return '';
  const balancesByToken = externalWallet.balances?.get?.(ownerKey);
  const allowancesBySpender = externalWallet.allowances?.get?.(ownerKey);
  if (!balancesByToken && !allowancesBySpender) return '';
  const balances = balancesByToken
    ? [...balancesByToken.entries()]
        .map(([token, record]) => `${token}:${record.balance.toString()}:${record.jHeight}:${record.transactionHash}`)
        .sort()
        .join(',')
    : '';
  const allowances = allowancesBySpender
    ? [...allowancesBySpender.entries()]
        .map(([key, record]) => `${key}:${record.allowance.toString()}:${record.jHeight}:${record.transactionHash}`)
        .sort()
        .join(',')
    : '';
  return `${ownerKey}|${balances}|${allowances}`;
}