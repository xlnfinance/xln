/** Local probe history contains projections only. Never publish live reports, log text, or storage paths. */
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { requireBoundaryInteger, requireBoundaryRecord } from '../../protocol/boundary-validation';
import { safeStringify } from '../../protocol/serialization';
import { decodeHltProbe, PROBE_FILE_BYTES, PROBE_ORDERS_PER_SECOND, type HltProbe, type HltProbeSample } from './probe';

type Plan = Pick<HltProbe, 'users' | 'workers' | 'batchMs' | 'seconds'>;
type Row = Record<string, unknown>;
const row = (value: unknown): Row => requireBoundaryRecord(value, 'HLT_PROBE_ROW');
const count = (value: unknown): number => requireBoundaryInteger(value, 'HLT_PROBE_COUNT');
const probeDir = (root: string): string => join(root, '.logs', 'qa', 'hlt', 'probes');

function readBounded(path: string, limit: number, tail = false): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (!tail && file.size > limit)) throw new Error('HLT_PROBE_SOURCE');
    const offset = Math.max(0, file.size - limit);
    const buffer = Buffer.alloc(file.size - offset);
    const length = readSync(fd, buffer, 0, buffer.length, offset);
    const text = buffer.toString('utf8', 0, length);
    if (offset === 0) return text;
    const boundary = text.indexOf('\n');
    return boundary === -1 ? '' : text.slice(boundary + 1);
  } finally {
    closeSync(fd);
  }
}

// Logs can be absent on startup failures and truncated by interrupted workers.
function* logRows(path: string, prefix: string, limit: number): Generator<Row> {
  let text: string;
  try {
    text = readBounded(path, limit, true);
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    try {
      yield row(JSON.parse(line.slice(prefix.length)));
    } catch {
      continue;
    }
  }
}

function windowFull(workDir: string): boolean {
  const lanes = join(workDir, 'prod-mesh', 'load-lanes');
  let hosts;
  try {
    hosts = readdirSync(lanes, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const host of hosts) {
    if (!host.isDirectory() || !/^host-\d+$/.test(host.name)) continue;
    const path = join(lanes, host.name, 'daemon.log');
    for (const profile of logRows(path, 'HLT_BOUNDED_SAME_PROFILE ', 64_000)) {
      const age = profile['oldestAtRejectionMs'];
      if (typeof age === 'number' && Number.isSafeInteger(age) && age >= 0) return true;
    }
  }
  return false;
}

function receipt(workDir: string, plan: Plan, startedAt: number) {
  const live = row(JSON.parse(readBounded(join(workDir, 'hlt-rust-h1-live.json'), 1_000_000)));
  const before = row(live['metricsBefore']);
  const after = row(live['metrics']);
  const heads = row(live['bilateralHeads']);
  const post = row(live['postReadbackSample']);
  const ledger = row(live['swapOperationLedger']);
  const lanes = row(live['laneQuiescence']);
  const orders = plan.users * PROBE_ORDERS_PER_SECOND * plan.seconds;
  const settled = orders / 2;
  const matchedMs = count(live['matchedElapsedMs']);
  const settledMs = count(live['fullySettledElapsedMs']);
  const start = count(before['sampledAtUnixMicros']);
  const end = count(after['sampledAtUnixMicros']);
  // The baseline poll precedes admission. Rust reports the final match in
  // wall-clock microseconds and its elapsed time rounded up to milliseconds.
  const lastMatch = count(after['lastMatchedAtUnixMicros']);
  const economicStart = lastMatch - matchedMs * 1_000;
  if (live['engine'] !== 'rust' || live['workload'] !== 'same' || live['evidence'] !== 'diagnostic' ||
      live['diagnosticOnly'] !== true || live['releaseEvidence'] !== false ||
      live['completionAuthority'] !== 'committed_trade_count_and_bilateral_account_heads' ||
      live['users'] !== plan.users || live['workers'] !== plan.workers || live['offerBatchMs'] !== plan.batchMs ||
      live['offeredWindowMs'] !== plan.seconds * 1_000 || live['submittedSwapOrders'] !== orders ||
      live['processedSwapOrders'] !== orders || ledger['accepted'] !== orders || ledger['accounts'] !== plan.users ||
      heads['accounts'] !== plan.users || lanes['openHubPeers'] !== plan.users || lanes['runtimes'] !== plan.users ||
      lanes['pendingRuntimeWork'] !== 0 || lanes['pendingAccountFrames'] !== 0 || lanes['accountMempoolTxs'] !== 0 ||
      live['matchedEconomicSwaps'] !== settled || matchedMs === 0 || settledMs < matchedMs || settledMs > 180_000 ||
      economicStart + 999 < start || lastMatch > end ||
      start < startedAt * 1_000 || after['pendingBatches'] !== 0 || after['activeShards'] !== 0 ||
      after['outboxFailures'] !== 0 || after['outboxRowsPending'] !== 0 || after['entityTxsPending'] !== 0 ||
      count(after['resolvingSwapOffers']) !== count(before['resolvingSwapOffers']) ||
      count(after['zeroFillSwapCancels']) !== count(before['zeroFillSwapCancels']) ||
      count(after['queueRejections']) !== count(before['queueRejections']) ||
      count(after['matchedSwaps']) - count(before['matchedSwaps']) !== settled ||
      count(after['orderbookTradeCount']) - count(before['orderbookTradeCount']) !== settled ||
      count(after['height']) <= count(before['height']) || count(heads['runtimeHeight']) < count(after['height']) ||
      count(post['height']) < count(heads['runtimeHeight']) || count(post['sampledAtUnixMicros']) <= end || end <= start) {
    throw new Error('HLT_PROBE_RECEIPT');
  }
  const result = { kind: 'completed', settled, matchedMs, settledMs, accounts: plan.users } satisfies HltProbe['result'];
  const provenance = row(row(live['environment'])['provenance']);
  const revision = provenance['gitSha'];
  return { result, start, economicStart, end, initial: count(before['matchedSwaps']),
    resolving: count(after['resolvingSwapOffers']),
    revision: provenance['gitDirtyFiles'] === 0 && typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision)
      ? revision : 'unknown' };
}

function interruptedBaseline(workDir: string, startedAt: number) {
  try {
    const base = row(JSON.parse(readBounded(join(workDir, 'hlt-probe-baseline.json'), 1_024)));
    const start = count(base['start']);
    return start >= startedAt * 1_000 ? { start, initial: count(base['initial']) } : undefined;
  } catch {
    return undefined;
  }
}

function samples(workDir: string, max: number, startedAt: number, verified?: ReturnType<typeof receipt>): HltProbe['samples'] {
  const baseline = verified ?? interruptedBaseline(workDir, startedAt);
  if (!baseline) return [];
  const points: { at: number; matched: number; resolving: number }[] = [];
  for (const sample of logRows(join(workDir, 'server.log'), '[H1] ', 4_000_000)) {
    try {
      const at = count(sample['sampledAtUnixMicros']);
      if (at < baseline.start || (verified && at > verified.end)) continue;
      const matched = count(sample['matchedSwaps']) - baseline.initial;
      const resolving = count(sample['resolvingSwapOffers']);
      if (matched < 0 || matched > max || resolving > max * 2) continue;
      points.push({ at, matched, resolving });
    } catch {
      continue;
    }
  }
  // The verified final hub poll also exists in the receipt, even if the
  // logger stopped before writing its last line. Never infer it on failure.
  if (verified) {
    points.push({ at: verified.end, matched: verified.result.settled, resolving: verified.resolving });
  }
  const output: HltProbeSample[] = [];
  for (const { at, matched, resolving } of points) {
    // The idle baseline is the zero point. Exclude setup time from the
    // playback clock without moving the settlement receipt or extending it.
    const ms = verified
      ? Math.max(0, Math.floor((at - verified.economicStart) / 1_000))
      : Math.round((at - baseline.start) / 1_000);
    const last = output.at(-1);
    if (ms > (verified?.result.settledMs ?? 180_000) || (last && (ms <= last.ms || matched < last.matched))) continue;
    output.push({ ms, matched, resolving });
  }
  if (output.length <= 128) return output;
  // Preserve both endpoints even when the stand was slow to drain.
  return Array.from({ length: 128 }, (_, i) => output[Math.floor(i * (output.length - 1) / 127)]!);
}

export function recordHltProbe(
  workDir: string, exitCode: number | null, startedAt: number,
  env: Readonly<Record<string, string | undefined>>, root = process.cwd(),
): { path: string; record: HltProbe } {
  const seconds = Number(env['XLN_HLT_DURATION_S']);
  if (seconds !== 2 && seconds !== 4) throw new Error('HLT_PROBE_DURATION');
  const plan: Plan = { seconds, users: Number(env['XLN_HLT_USERS']),
    workers: Number(env['XLN_RSCORE_AUTHORITY_WORKERS'] ?? 8), batchMs: Number(env['XLN_HLT_OFFER_BATCH_MS'] ?? 0) };
  let verified: ReturnType<typeof receipt> | undefined;
  let result: HltProbe['result'];
  if (exitCode !== 0) {
    result = { kind: 'failed', reason: windowFull(workDir) ? 'window-full' : 'incomplete' };
  } else {
    try {
      verified = receipt(workDir, plan, startedAt);
      result = verified.result;
    } catch {
      result = { kind: 'failed', reason: 'invalid-receipt' };
    }
  }
  const record = decodeHltProbe({
    version: 1, startedAt, revision: verified?.revision ?? 'unknown', ...plan, result,
    samples: samples(workDir, plan.users * PROBE_ORDERS_PER_SECOND * seconds / 2, startedAt, verified),
  });
  const directory = probeDir(root);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${startedAt}-${randomUUID()}.json`);
  writeFileSync(`${path}.tmp`, safeStringify(record) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return { path, record };
}

const filename = /^[1-9]\d{0,15}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;

/** Read only this writer's finalized files. Invalid records must not become dashboard data. */
export function readHltProbeHistory(root = process.cwd(), onInvalid?: () => void): HltProbe[] {
  const directory = probeDir(root);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter(entry => entry.isFile() && filename.test(entry.name))
    .sort((a, b) => Number.parseInt(b.name, 10) - Number.parseInt(a.name, 10))
    .slice(0, 50)
    .flatMap(entry => {
      try {
        const record = decodeHltProbe(JSON.parse(readBounded(join(directory, entry.name), PROBE_FILE_BYTES)));
        if (record.startedAt !== Number.parseInt(entry.name, 10)) throw new Error('HLT_PROBE_TIME_MISMATCH');
        return [record];
      } catch {
        onInvalid?.();
        return [];
      }
    });
}
