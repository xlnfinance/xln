import { toQuantity } from 'ethers';
import { isRecord } from '../../../core/support/boundary-guards';
import { BLOCK_PERIOD_SECONDS, GAS_LIMIT, GAS_TARGET, QUORUM, VALIDATOR_COUNT } from '../network';

export const WINDOW_MS = 600_000;
const DAY_SECONDS = 86_400;
const CYCLE_SECONDS = DAY_SECONDS - WINDOW_MS / 1000;
export type Mode = 'anchor' | 'smoke' | 'cycle' | 'day';

export function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('XLNC_' + reason);
}

export function fields(raw: unknown): Record<string, unknown> {
  requireFact(isRecord(raw), 'OBJECT');
  return raw;
}

function integer(raw: unknown): number {
  requireFact(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0, 'INTEGER');
  return raw;
}

export function quantity(raw: unknown): number {
  requireFact(typeof raw === 'string' && /^0x(?:0|[1-9a-f][a-f0-9]*)$/i.test(raw), 'QUANTITY');
  return integer(Number(raw));
}

function digest(raw: unknown): string {
  requireFact(typeof raw === 'string' && /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(raw), 'HASH');
  return raw.toLowerCase();
}

// Keep only canonical RPC fields so the cold marker goes through the same decoder as a live block.
export function header(raw: unknown) {
  const b = fields(raw);
  const number = quantity(b['number']);
  const timestamp = quantity(b['timestamp']);
  const gasUsed = quantity(b['gasUsed']);
  requireFact(quantity(b['gasLimit']) === GAS_LIMIT && gasUsed <= GAS_LIMIT, 'GAS');
  return { number, timestamp, hash: digest(b['hash']), stateRoot: digest(b['stateRoot']), gasUsed };
}

export type Header = ReturnType<typeof header>;
export type Vote = { signer: string; head: Header };

export function same(a: Header, b: Header): boolean {
  return (
    a.number === b.number &&
    a.hash === b.hash &&
    a.stateRoot === b.stateRoot &&
    a.timestamp === b.timestamp &&
    a.gasUsed === b.gasUsed
  );
}

export function votedBlock(votes: Vote[]) {
  requireFact(
    votes.length <= VALIDATOR_COUNT && new Set(votes.map(v => v.signer.toLowerCase())).size === votes.length,
    'DUPLICATE_VOTE',
  );
  const match = votes.find(v => votes.filter(other => same(other.head, v.head)).length >= QUORUM);
  requireFact(match, 'NO_COMMON_HEAD');
  const matchingRpcValidators = votes.filter(v => same(v.head, match.head)).map(v => v.signer);
  return { ...match.head, matchingRpcValidators };
}

export function votedHead(votes: Vote[], nowMs: number) {
  const tip = votedBlock(votes);
  const age = nowMs / 1000 - tip.timestamp;
  requireFact(tip.number > 0 && age >= 0 && age <= 2 * BLOCK_PERIOD_SECONDS, 'STALE_OR_FUTURE_HEAD');
  return tip;
}

// Fix T independently of any extra wait for validators. A later tip can hide a missed slot.
export const DAY_BLOCKS = DAY_SECONDS / BLOCK_PERIOD_SECONDS;
export function dayInterval(anchor: Header, target: Header) {
  requireFact(target.number === anchor.number + DAY_BLOCKS, 'BAD_DAY_TARGET');
  const seconds = target.timestamp - anchor.timestamp;
  requireFact(seconds >= DAY_SECONDS, 'SHORT_CHAIN_TIME');
  return { seconds, onSchedule: seconds === DAY_SECONDS };
}

export type EncodedAnchor = {
  head: ReturnType<typeof anchorFields>;
  startedMs: number;
  stoppedMs: number;
  fingerprint: string;
};

export function readAnchor(raw: unknown) {
  const a = fields(raw);
  const startedMs = integer(a['startedMs']);
  const stoppedMs = integer(a['stoppedMs']);
  const head = header(a['head']);
  requireFact(stoppedMs > startedMs && stoppedMs - startedMs <= WINDOW_MS, 'BAD_ANCHOR_WINDOW');
  const age = stoppedMs / 1000 - head.timestamp;
  requireFact(head.number > 0 && age >= 0 && age <= 2 * BLOCK_PERIOD_SECONDS, 'BAD_ANCHOR_HEAD');
  // Exclude every slot that could have arrived during shutdown, including 1 s of clock tolerance.
  const latestPossibleHeight = head.number + Math.floor((age + 1) / BLOCK_PERIOD_SECONDS);
  return { startedMs, stoppedMs, head, latestPossibleHeight, fingerprint: digest(a['fingerprint']) };
}

export function anchorFields(tip: Header) {
  return {
    hash: tip.hash,
    stateRoot: tip.stateRoot,
    number: toQuantity(tip.number),
    timestamp: toQuantity(tip.timestamp),
    gasUsed: toQuantity(tip.gasUsed),
    gasLimit: toQuantity(GAS_LIMIT),
  };
}

export function checkOffline(
  mode: Exclude<Mode, 'anchor'>,
  anchor: ReturnType<typeof readAnchor>,
  tip: Header,
  nowMs: number,
) {
  const requiredSeconds = mode === 'cycle' ? CYCLE_SECONDS : DAY_SECONDS;
  const offlineMs = nowMs - anchor.stoppedMs;
  const backlog = tip.number - anchor.latestPossibleHeight;
  const slots = tip.number - anchor.head.number;
  requireFact(tip.timestamp - anchor.head.timestamp >= slots * BLOCK_PERIOD_SECONDS, 'SHORT_CHAIN_TIME');
  if (mode === 'smoke') {
    requireFact(offlineMs > 0 && backlog > 0, 'NO_COLD_BLOCK');
    return { offlineMs, backlog };
  }
  requireFact(nowMs - anchor.startedMs >= DAY_SECONDS * 1000 && offlineMs >= requiredSeconds * 1000, 'SHORT_OFFLINE');
  requireFact(backlog * BLOCK_PERIOD_SECONDS >= requiredSeconds, 'SHORT_BACKLOG');
  return { offlineMs, backlog };
}

type Load = { blocks: number; meanGasUsedRatio: number; emptyBlocks: number };
export function coverage(mode: Mode, load: Load | undefined) {
  const fullDay = mode === 'day' && load !== undefined && load.blocks * BLOCK_PERIOD_SECONDS >= DAY_SECONDS;
  const dailyWindow =
    fullDay || (mode === 'cycle' && load !== undefined && load.blocks * BLOCK_PERIOD_SECONDS >= CYCLE_SECONDS);
  // EIP-1559 raises the base fee by 1/8 per full block, so the heaviest day that can be paid for runs at the target.
  const targetGasDay = fullDay && load.emptyBlocks === 0 && load.meanGasUsedRatio >= GAS_TARGET / GAS_LIMIT;
  return { dailyWindow, fullDay, targetGasDay };
}

export function checkWindow(elapsedMs: number) {
  requireFact(elapsedMs > 0 && elapsedMs <= WINDOW_MS, 'WINDOW_EXCEEDED');
}

export function checkFull(args: string[]) {
  const modes = args.filter(arg => arg.startsWith('--sync-mode'));
  requireFact(modes.length === 1 && modes[0] === '--sync-mode=FULL', 'FULL_ONLY');
  const formats = args.filter(arg => arg.startsWith('--data-storage-format'));
  requireFact(formats.length === 1 && formats[0] === '--data-storage-format=FOREST', 'FOREST_ONLY');
}

export function checkStopped(elapsedMs: number, exit: number, signal: NodeJS.Signals | number | null) {
  // Java returns 143 after handling SIGTERM with shutdown hooks.
  requireFact(signal === null && (exit === 0 || exit === 143), 'OBSERVER_SHUTDOWN');
  checkWindow(elapsedMs);
}
