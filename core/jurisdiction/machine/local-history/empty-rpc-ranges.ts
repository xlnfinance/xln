import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import type { EmptyRpcRange, ValidatorJBlockHeader, ValidatorJHistory } from '../../../types/jurisdiction-events';

const isHash = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);

const readRange = (value: unknown, through: number): EmptyRpcRange => {
  const record = requireBoundaryRecord(value, 'J_HISTORY_RPC_RANGE_INVALID');
  requireExactBoundaryKeys(record, ['from', 'to', 'scopeHash'], [], 'J_HISTORY_RPC_RANGE_FIELDS');
  const from = requireBoundaryInteger(record['from'], 'J_HISTORY_RPC_RANGE_FROM', 1);
  const to = requireBoundaryInteger(record['to'], 'J_HISTORY_RPC_RANGE_TO', from);
  if (to > through) throw new Error('J_HISTORY_RPC_RANGE_ABOVE_TIP');
  const scopeHash = record['scopeHash'];
  if (!isHash(scopeHash)) throw new Error('J_HISTORY_RPC_RANGE_SCOPE');
  return { from, to, scopeHash };
};

const append = (out: EmptyRpcRange[], range: EmptyRpcRange): void => {
  const last = out.at(-1);
  if (last && last.to + 1 === range.from && last.scopeHash === range.scopeHash) {
    out[out.length - 1] = { ...last, to: range.to };
  } else {
    out.push(range);
  }
};

// An indexed observation explicitly covers a span. An isolated receipt or a
// bare tip cannot assert that span. Dense observations supply each hash.
const verifiedRanges = (
  value: unknown,
  through: number,
  hashes: ReadonlyMap<unknown, unknown>,
  events: ReadonlyMap<unknown, unknown>,
  coveredFrom?: number,
): EmptyRpcRange[] => {
  if (!Array.isArray(value) || !value.length) throw new Error('J_HISTORY_RPC_RANGES_INVALID');
  const out: EmptyRpcRange[] = [];
  for (const raw of value) {
    const range = readRange(raw, through);
    if (range.from <= (out.at(-1)?.to ?? 0)) throw new Error('J_HISTORY_RPC_RANGES_OVERLAP');
    if (coveredFrom === undefined) {
      // Bound validation by the supplied evidence even on malformed inputs.
      for (let height = range.from; height <= range.to; height += 1) {
        if (!isHash(hashes.get(height))) throw new Error(`J_HISTORY_RPC_RANGE_HEADER:${height}`);
      }
    } else if (range.from < coveredFrom || !isHash(hashes.get(through))) {
      throw new Error(`J_HISTORY_RPC_RANGE_HEADER:${through}`);
    }
    for (const height of events.keys()) {
      if (typeof height === 'number' && height >= range.from && height <= range.to)
        throw new Error(`J_HISTORY_RPC_RANGE_EVENT:${height}`);
    }
    append(out, range);
  }
  return out;
};

export const assertStoredEmptyRpcRanges = (
  value: unknown,
  through: number,
  hashes: ReadonlyMap<unknown, unknown>,
  events: ReadonlyMap<unknown, unknown>,
  finalized = 0,
): void => {
  const ranges = verifiedRanges(value, through, hashes, events, 1);
  const first = ranges[0];
  if (!Array.isArray(value) || !first || ranges.length !== value.length || first.from <= finalized) {
    throw new Error('J_HISTORY_RPC_RANGES_NOT_CANONICAL');
  }
};

type Cut = { from: number; to: number };

// New authenticated reads replace only their own heights. A different scope
// inside an older interval must split it even when every header is identical.
const replaceRanges = (base: EmptyRpcRange[], updates: (EmptyRpcRange | Cut)[]): EmptyRpcRange[] => {
  const out: EmptyRpcRange[] = [];
  let index = 0;
  let old = base[index];
  for (const update of updates) {
    while (old && old.to < update.from) {
      append(out, old);
      old = base[++index];
    }
    if (old && old.from < update.from) append(out, { ...old, to: update.from - 1 });
    while (old && old.to <= update.to) old = base[++index];
    if (old && old.from <= update.to) old = { ...old, from: update.to + 1 };
    if ('scopeHash' in update) append(out, update);
  }
  while (old) {
    append(out, old);
    old = base[++index];
  }
  return out;
};

type Observation = Pick<ValidatorJHistory, 'scannedThroughHeight' | 'emptyRpcRanges'> & {
  coveredFrom?: number;
  tipBlockHash: string;
  headers?: ValidatorJBlockHeader[];
  blocks: { jHeight: number }[];
};

const observationRanges = (input: Observation): EmptyRpcRange[] => {
  if (!Object.hasOwn(input, 'emptyRpcRanges')) return [];
  // Two overlapping pages may carry the same header before WAL deduplication.
  const hashes = new Map<number, string>();
  for (const { jHeight, jBlockHash } of input.headers ?? []) {
    if (hashes.has(jHeight) && hashes.get(jHeight) !== jBlockHash) {
      throw new Error(`J_HISTORY_RPC_RANGE_HEADER_CONFLICT:${jHeight}`);
    }
    hashes.set(jHeight, jBlockHash);
  }
  if (input.coveredFrom !== undefined) hashes.set(input.scannedThroughHeight, input.tipBlockHash);
  const events = new Map(input.blocks.map(block => [block.jHeight, block]));
  return verifiedRanges(input.emptyRpcRanges, input.scannedThroughHeight, hashes, events, input.coveredFrom);
};

export const recordEmptyRpcRanges = (
  previous: EmptyRpcRange[] | undefined,
  input: Observation,
  finalized: number,
  events: ValidatorJHistory['eventBlocks'],
): Pick<ValidatorJHistory, 'emptyRpcRanges'> => {
  const incoming = observationRanges(input);
  if (!previous && !incoming.length) return {};
  const combined = replaceRanges(previous ?? [], incoming);
  const cuts: Cut[] = Array.from(events.keys()).sort((a, b) => a - b).map(from => ({ from, to: from }));
  if (finalized > 0) cuts.unshift({ from: 1, to: finalized });
  const remaining = replaceRanges(combined, cuts);
  return remaining.length ? { emptyRpcRanges: remaining } : {};
};

export const hasEmptyRpcCoverage = (
  history: ValidatorJHistory,
  from: number,
  to: number,
  scopeHash: string,
): boolean => {
  if (!history.emptyRpcRanges || !isHash(scopeHash) || !Number.isSafeInteger(from) || from < 1 ||
      !Number.isSafeInteger(to) || to < from || to > history.contiguousThroughHeight ||
      to > history.scannedThroughHeight) return false;
  const covered = history.emptyRpcRanges.some(range =>
    range.from <= from && range.to >= to && scopeHash === range.scopeHash);
  if (!covered || !isHash(history.blockHashes.get(to))) return false;
  for (const height of history.eventBlocks.keys()) if (height >= from && height <= to) return false;
  return true;
};
