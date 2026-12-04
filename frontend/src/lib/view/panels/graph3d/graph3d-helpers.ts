import type { DerivedAccountData } from '#lib/network3d/derivedAccount.ts';
import type { Delta } from '@xln/core/node/api/public/runtime-module';
import type { GraphTransactionLike } from './graph3d-types';

export type GraphAccountViewLike = {
  state: { deltas: Map<number, Delta> };
  mempool?: unknown[];
  mempoolCount?: number;
  currentFrame?: { height?: number };
  pendingFrame?: { height?: number; accountTxs?: unknown[] };
  activeDispute?: { startedByLeft: boolean; disputeTimeout: number; initialNonce: number };
};

export type ReserveMapLike = Map<string | number, bigint> | Record<string, unknown> | undefined;

export type GraphDualConnectionAccountInfo = {
  left: string;
  right: string;
  leftEntity: string;
  rightEntity: string;
};

export type GraphReplicaLike = {
  entityId?: string;
  signerId?: string | null;
  mempool?: unknown[];
  position?: { x: number; y: number; z: number; jurisdiction?: string } | null;
  state?: {
    reserves?: ReserveMapLike;
    accounts?: Map<string, GraphAccountViewLike> | null;
  } | null;
};

export type GraphGossipLike = {
  getProfiles?: () => Array<{ entityId?: string; name?: string }>;
  profiles?: Array<{ entityId?: string; name?: string }> | Map<string, { entityId?: string; name?: string }>;
} | null | undefined;

export type GraphPaymentRoute = {
  from: string;
  to: string;
  path: string[];
  type: 'direct' | 'multihop';
  description: string;
  cost: number;
  hops: number;
};

export type GraphScenarioStep = {
  timestamp: number;
  title: string;
  description: string;
  actions: string[];
};

export type GraphJReplicaLike = {
  name?: string;
  blockNumber?: number | bigint;
  mempool?: unknown[];
};

/**
 * J-block height of a replica. The runtime type (JReplica) only ever carries `blockNumber`;
 * reading a `jHeight` field here silently yielded 0 and made block-history diffing fire on
 * phantom height jumps.
 */
export function graphJReplicaHeight(replica: GraphJReplicaLike | null | undefined): number {
  const height = Number(replica?.blockNumber ?? 0);
  return Number.isFinite(height) && height > 0 ? height : 0;
}

export function findGraphJReplica(
  replicas: Map<string, GraphJReplicaLike> | null | undefined,
  jurisdictionName: string,
): GraphJReplicaLike | undefined {
  if (!(replicas instanceof Map)) return undefined;
  return replicas.get(jurisdictionName)
    ?? Array.from(replicas.values()).find((replica) => replica.name === jurisdictionName);
}

const BANK_NAMES: string[] = [];
const SP500_TICKERS = [
  'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'NVDA', 'META', 'TSLA',
  'BRK.B', 'JPM', 'V', 'MA', 'BAC', 'WFC', 'GS', 'MS',
  'UNH', 'JNJ', 'LLY', 'PFE', 'ABBV', 'TMO', 'MRK',
  'WMT', 'PG', 'KO', 'PEP', 'COST', 'HD', 'MCD', 'NKE',
  'XOM', 'CVX', 'BA', 'CAT', 'GE', 'MMM',
  'DIS', 'NFLX', 'CMCSA', 'T', 'VZ',
  'INTC', 'CSCO', 'ORCL', 'CRM', 'AMD'
];
const FED_NAMES = new Map([
  ['federal_reserve', 'Federal Reserve'],
  ['ecb', 'European Central Bank'],
  ['boc', 'Bank of China'],
  ['boj', 'Bank of Japan'],
  ['boe', 'Bank of England'],
  ['snb', 'Swiss National Bank'],
  ['rbi', 'Reserve Bank of India'],
  ['cbr', 'Central Bank of Russia'],
  ['bundesbank', 'Bundesbank']
]);
const FED_FLAGS = new Map([
  ['federal_reserve', ''],
  ['ecb', ''],
  ['boc', ''],
  ['boj', ''],
  ['boe', ''],
  ['snb', ''],
  ['rbi', ''],
  ['cbr', ''],
  ['bundesbank', '']
]);
const AHB_NAMES: Map<string, string> = new Map([
  ['2', 'Alice'],
  ['3', 'Hub'],
  ['4', 'Bob'],
]);

export function graphReserveValues(reserves: ReserveMapLike): bigint[] {
  if (!reserves) return [];
  if (reserves instanceof Map) return Array.from(reserves.values());
  if (typeof reserves === 'object') {
    return Object.values(reserves).map((value: unknown) => {
      if (typeof value === 'string') return BigInt(value.replace(/n$/, ''));
      return BigInt(value as bigint);
    });
  }
  return [];
}

export function graphReserveValue(reserves: ReserveMapLike, key: string): bigint {
  if (!reserves) return 0n;
  if (reserves instanceof Map) {
    return reserves.get(key) || reserves.get(Number(key)) || 0n;
  }
  if (typeof reserves === 'object') {
    const value = reserves[key];
    if (value === undefined || value === null) return 0n;
    if (typeof value === 'string') return BigInt(value.replace(/n$/, ''));
    return BigInt(value as bigint);
  }
  return 0n;
}

export function formatGraphMempoolTxLabel(
  tx: GraphTransactionLike | null | undefined,
  getTokenDecimals: (tokenId: number) => number,
  blockHeight?: number,
): string {
  if (!tx) return 'batch';
  if (tx.type === 'batch' && tx.data?.batch) {
    const batch = tx.data.batch;
    const parts: string[] = [];
    const reserveToReserveCount = batch.reserveToReserve?.length || 0;
    if (reserveToReserveCount > 0) parts.push(`${reserveToReserveCount}R2R`);
    const reserveToCollateralCount = batch.reserveToCollateral?.length || 0;
    if (reserveToCollateralCount > 0) parts.push(`+${reserveToCollateralCount}R2C`);
    const settlements = batch.settlements || [];
    let withdrawals = 0;
    let deposits = 0;
    for (const settle of settlements) {
      for (const diff of settle.diffs || []) {
        if (diff.collateralDiff < 0) withdrawals++;
        if (diff.collateralDiff > 0) deposits++;
      }
    }
    if (withdrawals > 0) parts.push(`-${withdrawals}W`);
    if (deposits > 0) parts.push(`+${deposits}D`);
    const summary = parts.join(' ') || 'empty';
    const fromEntity = tx.entityId?.slice(-1) || '?';
    return `E${fromEntity}: ${summary}`;
  }
  const blockPrefix = blockHeight !== undefined ? `#${blockHeight} ` : '';
  const type = (tx.type || 'tx').toUpperCase();
  const from = tx.from?.slice(-1) || '?';
  const to = tx.to?.slice(-1) || '?';
  const tokenId = Number(tx.tokenId ?? tx.data?.tokenId);
  const amount = tx.amount
    ? `${formatGraphFinancialAmount(BigInt(tx.amount), getTokenDecimals(tokenId))}`
    : '';
  return `${blockPrefix}${type}: ${from}→${to} ${amount}`.trim();
}

export function formatGraphFinancialAmount(amount: bigint, decimals: number): string {
  if (amount === 0n) return '0';
  const isNegative = amount < 0n;
  const absoluteAmount = isNegative ? -amount : amount;
  const divisor = 10n ** BigInt(decimals);
  const wholePart = absoluteAmount / divisor;
  const fractionalPart = absoluteAmount % divisor;
  if (fractionalPart === 0n) {
    return `${isNegative ? '-' : ''}${wholePart.toLocaleString()}`;
  }
  const fractionalStr = fractionalPart.toString().padStart(decimals, '0');
  const trimmed = fractionalStr.replace(/0+$/, '');
  const formatted = trimmed.slice(0, 4);
  return `${isNegative ? '-' : ''}${wholePart.toLocaleString()}.${formatted}`;
}

export function formatGraphReserveBadge(amount: bigint, decimals: number, symbol: string): string {
  const reserveValue = Number(amount) / 10 ** decimals;
  const suffix = ` ${symbol}`;
  if (reserveValue >= 1000000) {
    const millions = reserveValue / 1000000;
    return ` ${millions % 1 === 0 ? millions.toFixed(0) : millions.toFixed(1)}M${suffix}`;
  }
  if (reserveValue >= 1000) return ` ${(reserveValue / 1000).toFixed(0)}K${suffix}`;
  if (reserveValue > 0) return ` ${reserveValue.toFixed(0)}${suffix}`;
  return ` 0 ${symbol}`;
}

export function formatGraphEntityReserveBalances(input: {
  reserves: ReserveMapLike;
  selectedTokenId: number;
  getTokenSymbol: (tokenId: number) => string;
  getTokenDecimals: (tokenId: number) => number;
}): string {
  if (!input.reserves) return '  Reserves loading...';
  const entries = input.reserves instanceof Map
    ? Array.from(input.reserves.entries())
    : Object.entries(input.reserves).map(([tokenId, amount]) => [tokenId, typeof amount === 'string' ? BigInt(amount.replace(/n$/, '')) : BigInt(amount as bigint)] as const);
  if (entries.length === 0) return '  No token reserves';
  const balanceLines: string[] = [];
  for (const [tokenIdKey, amount] of entries) {
    const tokenId = Number(tokenIdKey);
    if (Number.isNaN(tokenId)) continue;
    const formattedAmount = formatGraphFinancialAmount(BigInt(amount), input.getTokenDecimals(tokenId));
    const marker = tokenId === input.selectedTokenId ? '▸ ' : '  ';
    balanceLines.push(`${marker}${input.getTokenSymbol(tokenId)}: ${formattedAmount}`);
  }
  return balanceLines.join('\n') || '  No token reserves';
}

export function getGraphEntityFlag(signerId: string | null | undefined): string {
  const normalized = String(signerId || '').toLowerCase();
  for (const [key, flag] of FED_FLAGS) {
    if (normalized.includes(key)) return flag;
  }
  return '';
}

export function formatGraphEntityShortName(input: {
  entityId: string;
  runtimeShortId?: string | null | undefined;
  signerId?: string | null | undefined;
}): string {
  const shortId = input.runtimeShortId || '';
  if (shortId && AHB_NAMES.has(shortId)) {
    return `${AHB_NAMES.get(shortId)!} (${compactEntityId(input.entityId)})`;
  }
  const tag = compactEntityId(input.entityId);
  const signerId = String(input.signerId || '');
  if (signerId) {
    for (const ticker of SP500_TICKERS) {
      if (signerId.includes(ticker)) return `${ticker} (${tag})`;
    }
    const normalized = signerId.toLowerCase();
    for (const [key, name] of FED_NAMES) {
      if (normalized.includes(key)) return `${name} (${tag})`;
    }
    const hash = input.entityId.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
    const defaultBank = BANK_NAMES.length > 0 ? BANK_NAMES[hash % BANK_NAMES.length] : 'Bank';
    return `${defaultBank || 'Bank'} (${tag})`;
  }
  return tag;
}

export function findGraphReplicaByEntityId(
  replicas: Map<string, GraphReplicaLike>,
  entityId: string,
): GraphReplicaLike | null {
  for (const [key, replica] of replicas.entries()) {
    if (key.startsWith(`${entityId}:`)) return replica;
  }
  return null;
}

export function getGraphEntityNameFromGossip(gossip: GraphGossipLike, entityId: string): string {
  if (!gossip) return '';
  const source = typeof gossip.getProfiles === 'function' ? gossip.getProfiles() : (gossip.profiles || []);
  const profiles = source instanceof Map ? [...source.values()] : source;
  const profile = profiles.find((item) => String(item.entityId || '') === entityId);
  return String(profile?.name || '');
}

export function getGraphSignerIdForEntity(replicas: Map<string, GraphReplicaLike>, entityId: string): string {
  for (const key of replicas.keys()) {
    if (key.startsWith(`${entityId}:`)) return key.slice(entityId.length + 1);
  }
  return entityId;
}

export function graphEntityHasReserves(replicas: Map<string, GraphReplicaLike>, entityId: string): boolean {
  const replica = findGraphReplicaByEntityId(replicas, entityId);
  if (!replica) return false;
  for (const amount of graphReserveValues(replica.state?.reserves)) {
    if (amount > 0n) return true;
  }
  return false;
}

export function formatGraphEntityBalanceInfo(input: {
  entityId: string;
  replicas: Map<string, GraphReplicaLike>;
  selectedTokenId: number;
  getTokenSymbol: (tokenId: number) => string;
  getTokenDecimals: (tokenId: number) => number;
}): string {
  const replica = findGraphReplicaByEntityId(input.replicas, input.entityId);
  return formatGraphEntityReserveBalances({
    reserves: replica?.state?.reserves,
    selectedTokenId: input.selectedTokenId,
    getTokenSymbol: input.getTokenSymbol,
    getTokenDecimals: input.getTokenDecimals,
  });
}

export function formatGraphEntityShortNameFromReplicas(input: {
  entityId: string;
  replicas: Map<string, GraphReplicaLike>;
  getEntityShortId: (entityId: string) => string | null | undefined;
}): string {
  const replica = findGraphReplicaByEntityId(input.replicas, input.entityId);
  return formatGraphEntityShortName({
    entityId: input.entityId,
    runtimeShortId: input.getEntityShortId(input.entityId),
    signerId: replica?.signerId,
  });
}

export function buildGraphAvailableRoutes(input: {
  replicas: Map<string, GraphReplicaLike>;
  from: string;
  to: string;
  getEntityShortName: (entityId: string) => string;
  maxHops?: number;
}): GraphPaymentRoute[] {
  const routes: GraphPaymentRoute[] = [];
  const fromReplica = findGraphReplicaByEntityId(input.replicas, input.from);
  if (fromReplica?.state?.accounts?.has(input.to)) {
    routes.push({
      from: input.from,
      to: input.to,
      path: [input.from, input.to],
      type: 'direct',
      description: `Direct: ${input.getEntityShortName(input.from)} → ${input.getEntityShortName(input.to)}`,
      cost: 0,
      hops: 1,
    });
  }

  const queue: Array<{ current: string; path: string[] }> = [{ current: input.from, path: [input.from] }];
  const visited = new Set<string>([input.from]);
  const maxHops = input.maxHops ?? 10;
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { current, path } = item;
    if (path.length > maxHops) continue;
    const currentReplica = findGraphReplicaByEntityId(input.replicas, current);
    if (!currentReplica?.state?.accounts) continue;
    for (const [neighbor] of currentReplica.state.accounts.entries()) {
      const neighborStr = String(neighbor);
      if (neighborStr === input.to && path.length > 1) {
        const fullPath = [...path, input.to];
        routes.push({
          from: input.from,
          to: input.to,
          path: fullPath,
          type: 'multihop',
          description: fullPath.map((id) => input.getEntityShortName(id)).join(' → '),
          cost: fullPath.length - 1,
          hops: fullPath.length - 1,
        });
      } else if (!visited.has(neighborStr) && neighborStr !== input.to) {
        visited.add(neighborStr);
        queue.push({ current: neighborStr, path: [...path, neighborStr] });
      }
    }
  }

  return routes.sort((a, b) => a.hops - b.hops);
}

export function formatGraphDualConnectionAccountInfo(input: {
  leftId: string;
  rightId: string;
  accountData: GraphAccountViewLike | null | undefined;
  selectedTokenId: number;
  getAccountTokenDelta: (accountData: GraphAccountViewLike, tokenId: number) => Delta | null;
  deriveEntry: (tokenDelta: unknown, isLeft: boolean) => DerivedAccountData;
  getEntityShortName: (entityId: string) => string;
  getTokenDecimals: (tokenId: number) => number;
}): GraphDualConnectionAccountInfo {
  const leftEntity = input.getEntityShortName(input.leftId);
  const rightEntity = input.getEntityShortName(input.rightId);
  if (!input.accountData) {
    return { left: 'No account', right: 'No account', leftEntity, rightEntity };
  }
  const deltas = input.accountData.state.deltas;
  const availableTokens = deltas instanceof Map
    ? Array.from(deltas.keys()).sort((a, b) => a - b)
    : [];
  if (availableTokens.length === 0) {
    return { left: 'No tokens', right: 'No tokens', leftEntity, rightEntity };
  }
  const tokenDelta = input.getAccountTokenDelta(input.accountData, input.selectedTokenId);
  const displayTokenId = input.selectedTokenId;
  if (!tokenDelta) return { left: `Token ${displayTokenId} absent`, right: `Token ${displayTokenId} absent`, leftEntity, rightEntity };
  const leftDerived = input.deriveEntry(tokenDelta, true);
  const rightDerived = input.deriveEntry(tokenDelta, false);
  const decimals = input.getTokenDecimals(displayTokenId);
  const leftCollateral = formatGraphFinancialAmount(BigInt(Math.floor(leftDerived.collateral)), decimals);
  const leftNet = formatGraphFinancialAmount(BigInt(Math.floor(leftDerived.delta)), decimals);
  const leftPeerCredit = formatGraphFinancialAmount(BigInt(Math.floor(leftDerived.peerCreditLimit)), decimals);
  const leftOwnCredit = formatGraphFinancialAmount(BigInt(Math.floor(leftDerived.ownCreditLimit)), decimals);
  const rightCollateral = formatGraphFinancialAmount(BigInt(Math.floor(rightDerived.collateral)), decimals);
  const rightNet = formatGraphFinancialAmount(BigInt(Math.floor(rightDerived.delta)), decimals);
  const rightPeerCredit = formatGraphFinancialAmount(BigInt(Math.floor(rightDerived.peerCreditLimit)), decimals);
  const rightOwnCredit = formatGraphFinancialAmount(BigInt(Math.floor(rightDerived.ownCreditLimit)), decimals);
  return {
    left: `Their Credit: ${leftPeerCredit}\nCollateral: ${leftCollateral}\nOur Credit: ${leftOwnCredit}\nNet: ${leftNet}`,
    right: `Our Credit: ${rightOwnCredit}\nCollateral: ${rightCollateral}\nTheir Credit: ${rightPeerCredit}\nNet: ${rightNet}`,
    leftEntity,
    rightEntity,
  };
}

export function formatGraphDualConnectionAccountInfoFromReplicas(input: {
  entityA: string;
  entityB: string;
  replicas: Map<string, GraphReplicaLike>;
  selectedTokenId: number;
  getAccountTokenDelta: (accountData: GraphAccountViewLike, tokenId: number) => Delta | null;
  deriveEntry: (tokenDelta: unknown, isLeft: boolean) => DerivedAccountData;
  getEntityShortName: (entityId: string) => string;
  getTokenDecimals: (tokenId: number) => number;
}): GraphDualConnectionAccountInfo {
  const isALeft = input.entityA < input.entityB;
  const leftId = isALeft ? input.entityA : input.entityB;
  const rightId = isALeft ? input.entityB : input.entityA;
  let accountData: GraphAccountViewLike | null = null;
  const leftReplica = findGraphReplicaByEntityId(input.replicas, leftId);
  if (leftReplica?.state?.accounts) {
    accountData = leftReplica.state.accounts.get(rightId) || null;
  }
  if (!accountData) {
    const rightReplica = findGraphReplicaByEntityId(input.replicas, rightId);
    if (rightReplica?.state?.accounts) {
      accountData = rightReplica.state.accounts.get(leftId) || null;
    }
  }
  return formatGraphDualConnectionAccountInfo({
    leftId,
    rightId,
    accountData,
    selectedTokenId: input.selectedTokenId,
    getAccountTokenDelta: input.getAccountTokenDelta,
    deriveEntry: input.deriveEntry,
    getEntityShortName: input.getEntityShortName,
    getTokenDecimals: input.getTokenDecimals,
  });
}

export function parseGraphScenarioSteps(text: string): GraphScenarioStep[] {
  const parsed: GraphScenarioStep[] = [];
  const sections = String(text || '').split('===').filter(section => section.trim());
  for (const section of sections) {
    const lines = section.trim().split('\n');
    let timestamp = 0;
    let title = '';
    let description = '';
    const actions: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('t=')) timestamp = Number.parseInt(trimmed.slice(2), 10);
      else if (trimmed.startsWith('title:')) title = trimmed.slice(6).trim();
      else if (trimmed.startsWith('description:')) description = trimmed.slice(12).trim();
      else if (trimmed && !trimmed.startsWith('#') && !trimmed.match(/^[A-Z]/)) {
        actions.push(trimmed);
      }
    }
    if (title) {
      parsed.push({ timestamp, title, description, actions });
    }
  }
  return parsed;
}

function compactEntityId(entityId: string): string {
  const raw = String(entityId || '').trim();
  if (/^0x0{40,}[0-9a-f]{1,8}$/i.test(raw)) {
    return `#${Number.parseInt(raw.slice(-8), 16)}`;
  }
  return raw.length > 14 ? `${raw.slice(0, 6)}…${raw.slice(-4)}` : raw;
}
