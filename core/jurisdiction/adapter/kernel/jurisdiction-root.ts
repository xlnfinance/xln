import { id } from 'ethers';
import { isTronChainId, isXlncKindChainId } from '../chain-ids';
import { safeParse, safeStringify } from '../../../protocol/serialization';
import { exactKeys, isRecord } from '../../../support/boundary-guards';

function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('XLNC_' + reason);
}
function fields(raw: unknown): Record<string, unknown> {
  requireFact(isRecord(raw), 'OBJECT');
  return raw;
}

export type Deployment = {
  chainId: number;
  depository: string;
  entityRegistry: string;
  entityRegistryDeploymentBlock: number;
};

export type DailyEntry = Deployment & {
  genesisHash: string;
  number: number;
  hash: string;
  /** Unix seconds. */
  timestamp: number;
} & (
  | { finality: 'qbft'; stateRoot: string; totalDifficulty: string }
  | { finality: 'finalized'; stateRoot: string; totalDifficulty: string | null }
  | { finality: 'tron-confirmed-rpc'; stateRoot: null; totalDifficulty: null }
);

export type DailyManifest = {
  generatedAt: string;
  previousRoot: string | null;
  entries: DailyEntry[];
  root: string;
};

const HOUR_MS = 3_600_000;
const ENTRY_KEYS = [
  'chainId', 'depository', 'entityRegistry', 'entityRegistryDeploymentBlock', 'genesisHash',
  'number', 'hash', 'timestamp', 'finality', 'stateRoot', 'totalDifficulty',
];

function positive(value: unknown): number {
  requireFact(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'DAILY_POSITIVE_INTEGER');
  return value;
}

function digest(value: unknown): string {
  requireFact(typeof value === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(value), 'DAILY_HASH');
  return value;
}

function address(value: unknown): string {
  requireFact(typeof value === 'string' && /^0x(?!0{40}$)[0-9a-f]{40}$/.test(value), 'DAILY_ADDRESS');
  return value;
}

function entryOf(raw: unknown, generatedMs: number): DailyEntry {
  const row = fields(raw);
  exactKeys(row, ENTRY_KEYS, 'XLNC_DAILY_ENTRY');
  const identity = {
    chainId: positive(row['chainId']),
    depository: address(row['depository']),
    entityRegistry: address(row['entityRegistry']),
    entityRegistryDeploymentBlock: positive(row['entityRegistryDeploymentBlock']),
    genesisHash: digest(row['genesisHash']),
    number: positive(row['number']),
    hash: digest(row['hash']),
    timestamp: positive(row['timestamp']),
  };
  const { chainId, depository, entityRegistry, entityRegistryDeploymentBlock, number, hash, timestamp } = identity;
  requireFact(depository !== entityRegistry && number >= entityRegistryDeploymentBlock, 'DAILY_DEPLOYMENT');
  requireFact(hash !== identity.genesisHash, 'DAILY_GENESIS');
  const age = generatedMs - timestamp * 1000;
  requireFact(age >= 0 && age <= HOUR_MS, 'DAILY_BLOCK_TIME');
  const { finality, totalDifficulty } = row;
  if (isTronChainId(chainId)) {
    requireFact(finality === 'tron-confirmed-rpc' && row['stateRoot'] === null && totalDifficulty === null, 'DAILY_TRON');
    requireFact(BigInt(hash.slice(0, 18)) === BigInt(number), 'DAILY_TRON_HEIGHT');
    return { ...identity, finality, stateRoot: null, totalDifficulty };
  }
  const stateRoot = digest(row['stateRoot']);
  requireFact(totalDifficulty === null || (typeof totalDifficulty === 'string' &&
    /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(totalDifficulty)), 'DAILY_DIFFICULTY');
  if (isXlncKindChainId(chainId)) {
    // Our QBFT genesis and each block contribute exactly one unit of difficulty.
    requireFact(finality === 'qbft' && totalDifficulty !== null &&
      BigInt(totalDifficulty) === BigInt(number) + 1n, 'DAILY_QBFT');
    return { ...identity, finality, stateRoot, totalDifficulty };
  }
  requireFact(finality === 'finalized', 'DAILY_FINALITY');
  return { ...identity, finality, stateRoot, totalDifficulty };
}

const byNetwork = (a: Deployment, b: Deployment) =>
  a.chainId - b.chainId || (a.depository < b.depository ? -1 : a.depository === b.depository ? 0 : 1);

function manifestOf(input: unknown, nowMs: number, historical: boolean): DailyManifest {
  const raw = fields(input);
  exactKeys(raw, ['generatedAt', 'entries', 'previousRoot', 'root'], 'XLNC_DAILY_MANIFEST');
  const { generatedAt, previousRoot } = raw;
  requireFact(typeof generatedAt === 'string' && Number.isFinite(Date.parse(generatedAt)), 'DAILY_DATE');
  const generatedMs = Date.parse(generatedAt);
  requireFact(new Date(generatedMs).toISOString() === generatedAt && generatedMs > 0, 'DAILY_UTC');
  requireFact(Number.isSafeInteger(nowMs) && generatedMs <= nowMs, 'DAILY_FUTURE');
  requireFact(historical || nowMs - generatedMs <= 36 * HOUR_MS, 'DAILY_STALE');
  const rows = raw['entries'];
  requireFact(Array.isArray(rows) && rows.length > 0, 'DAILY_EMPTY');
  const entries = rows.map(row => entryOf(row, generatedMs));
  for (const [i, entry] of entries.entries()) {
    const prior = entries[i - 1];
    if (!prior) continue;
    requireFact(byNetwork(prior, entry) < 0, 'DAILY_ORDER_OR_DUPLICATE');
    if (entry.chainId === prior.chainId) {
      requireFact(entry.genesisHash === prior.genesisHash && entry.hash === prior.hash &&
        entry.number === prior.number && entry.stateRoot === prior.stateRoot &&
        entry.timestamp === prior.timestamp && entry.totalDifficulty === prior.totalDifficulty, 'DAILY_CHAIN_MISMATCH');
    }
  }
  const body = { generatedAt, previousRoot: previousRoot === null ? null : digest(previousRoot), entries };
  const root = digest(raw['root']);
  requireFact(root === id(safeStringify(body)), 'DAILY_ROOT_MISMATCH');
  return { ...body, root };
}

/** The caller still verifies the selected deployment and genesis against its own network. */
export function readVerifiedManifest(text: string, nowMs: number): DailyManifest {
  return manifestOf(safeParse(text), nowMs, false);
}

export function buildDailyManifest(entries: readonly DailyEntry[], nowMs: number, prior: DailyManifest | null): DailyManifest {
  const generatedAt = new Date(nowMs).toISOString();
  const previous = prior && manifestOf(prior, nowMs, true);
  const body = { generatedAt, previousRoot: previous?.root ?? null, entries: [...entries].sort(byNetwork) };
  const next = manifestOf({ ...body, root: id(safeStringify(body)) }, nowMs, false);
  if (previous) {
    requireFact(previous.generatedAt.slice(0, 10) < generatedAt.slice(0, 10), 'DAILY_ALREADY_OBSERVED');
    for (const current of next.entries) {
      const last = previous.entries.find(row => row.chainId === current.chainId);
      if (!last) continue;
      requireFact(last.genesisHash === current.genesisHash && last.number < current.number &&
        last.timestamp < current.timestamp && last.hash !== current.hash, 'DAILY_CHAIN_REGRESSION');
      const same = previous.entries.find(row => byNetwork(row, current) === 0);
      requireFact(!same || (same.entityRegistry === current.entityRegistry &&
        same.entityRegistryDeploymentBlock === current.entityRegistryDeploymentBlock), 'DAILY_DEPLOYMENT_CHANGED');
    }
  }
  return next;
}

export function readPreviousManifest(text: string, nowMs: number): DailyManifest {
  return manifestOf(safeParse(text), nowMs, true);
}
