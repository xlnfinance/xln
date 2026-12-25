import { PERF_SECTIONS, type PerfReport, type PerfSection, type SectionPercentiles, type SlowFrameRecord } from './types';

const BUCKET_COUNT = 448;
const WINDOW_MS = 60_000;
const MAX_VALUE_US = 0x7fffffff;
const MAX_SLOW_FRAMES = 16;

type RuntimeClockGlobal = typeof globalThis & {
  Bun?: { nanoseconds?: () => number };
  performance?: { now?: () => number };
};

const readClockNs = (): number => {
  const host = typeof globalThis !== 'undefined' ? (globalThis as RuntimeClockGlobal) : undefined;
  // Always invoke nanoseconds/now as methods on their receivers: detaching
  // `performance.now` throws `TypeError: Illegal invocation` in Chromium and
  // `ERR_INVALID_THIS` in Node (Bun hides it by taking `Bun.nanoseconds`).
  if (typeof host?.Bun?.nanoseconds === 'function') return host.Bun.nanoseconds();
  if (typeof host?.performance?.now === 'function') return Math.floor(host.performance.now() * 1_000_000);
  return Date.now() * 1_000_000;
};

export const nowMicros = (): number => Math.floor(readClockNs() / 1_000);

const measureClockStepUs = (): number => {
  const first = readClockNs();
  for (let i = 0; i < 64; i += 1) {
    const next = readClockNs();
    if (next > first) return Math.max(1, Math.round((next - first) / 1_000));
  }
  return 1_000;
};

const clampLatencyUs = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= MAX_VALUE_US) return MAX_VALUE_US;
  return Math.floor(value);
};

/**
 * 16 linear buckets [0..15], then 27 logarithmic groups of 16 buckets covering [16..0x7fffffff].
 * Total: 16 + 27 * 16 = 448 buckets (32,256 bytes across 9 sections x 2 windows).
 */
export const latencyUsToBucket = (rawUs: number): number => {
  const v = clampLatencyUs(rawUs);
  if (v < 16) return v;
  const s = 27 - Math.clz32(v);
  const m = (v >>> s) - 16;
  return 16 + s * 16 + m;
};

export const bucketToUpperUs = (bucket: number): number => {
  if (bucket <= 0) return 0;
  if (bucket < 16) return bucket;
  const clamped = bucket >= BUCKET_COUNT ? BUCKET_COUNT - 1 : bucket;
  const offset = clamped - 16;
  const s = offset >>> 4;
  const m = offset & 15;
  return (((17 + m) << s) >>> 0) - 1;
};

type WindowSlot = {
  buckets: Uint32Array[];
  counts: Float64Array;
  sums: Float64Array;
  maxes: Float64Array;
  slowFrames: SlowFrameRecord[];
};

const createWindowSlot = (): WindowSlot => ({
  buckets: PERF_SECTIONS.map(() => new Uint32Array(BUCKET_COUNT)),
  counts: new Float64Array(PERF_SECTIONS.length),
  sums: new Float64Array(PERF_SECTIONS.length),
  maxes: new Float64Array(PERF_SECTIONS.length),
  slowFrames: [],
});

const clearWindowSlot = (slot: WindowSlot): void => {
  for (const hist of slot.buckets) hist.fill(0);
  slot.counts.fill(0);
  slot.sums.fill(0);
  slot.maxes.fill(0);
  slot.slowFrames.length = 0;
};

const SECTION_INDEX: Record<PerfSection, number> = Object.fromEntries(
  PERF_SECTIONS.map((name, index) => [name, index]),
) as Record<PerfSection, number>;

const percentileFromHist = (hist: Uint32Array, total: number, quantile: number): number => {
  if (total <= 0) return 0;
  const target = Math.max(1, Math.ceil(total * quantile));
  let seen = 0;
  for (let b = 0; b < BUCKET_COUNT; b += 1) {
    seen += hist[b] ?? 0;
    if (seen >= target) return bucketToUpperUs(b);
  }
  return MAX_VALUE_US;
};

const windows: [WindowSlot, WindowSlot] = [createWindowSlot(), createWindowSlot()];
let currentWindowId = Math.floor(Date.now() / WINDOW_MS);
let currentSlotIdx = 0;
let clockStepUs = 0;

const rotateWindows = (nowMs = Date.now()): WindowSlot => {
  const nextWindowId = Math.floor(nowMs / WINDOW_MS);
  const delta = nextWindowId - currentWindowId;
  if (delta >= 2) {
    clearWindowSlot(windows[0]);
    clearWindowSlot(windows[1]);
    currentWindowId = nextWindowId;
    currentSlotIdx = 0;
  } else if (delta === 1) {
    currentSlotIdx = currentSlotIdx === 0 ? 1 : 0;
    const nextSlot = currentSlotIdx === 0 ? windows[0] : windows[1];
    clearWindowSlot(nextSlot);
    currentWindowId = nextWindowId;
  }
  return currentSlotIdx === 0 ? windows[0] : windows[1];
};

export const getClockStepUs = (): number => {
  if (clockStepUs === 0) clockStepUs = measureClockStepUs();
  return clockStepUs;
};

export const recordPerfUs = (section: PerfSection, rawUs: number): void => {
  const idx = SECTION_INDEX[section];
  const slot = rotateWindows();
  const value = clampLatencyUs(rawUs);
  const hist = slot.buckets[idx];
  const bucket = latencyUsToBucket(value);
  if (hist) hist[bucket] = (hist[bucket] ?? 0) + 1;
  slot.counts[idx] = (slot.counts[idx] ?? 0) + 1;
  slot.sums[idx] = (slot.sums[idx] ?? 0) + value;
  if (value > (slot.maxes[idx] ?? 0)) slot.maxes[idx] = value;
};

export const recordSlowFrame = (height: number, rawTotalUs: number): void => {
  const slot = rotateWindows();
  const totalUs = clampLatencyUs(rawTotalUs);
  const frames = slot.slowFrames;
  if (frames.length < MAX_SLOW_FRAMES) {
    frames.push({ height, totalUs, at: Date.now() });
    frames.sort((a, b) => b.totalUs - a.totalUs);
    return;
  }
  const tail = frames[frames.length - 1];
  if (tail && totalUs <= tail.totalUs) return;
  frames[frames.length - 1] = { height, totalUs, at: Date.now() };
  frames.sort((a, b) => b.totalUs - a.totalUs);
};

export const readPerfReport = (): PerfReport => {
  rotateWindows();
  const merged = new Uint32Array(BUCKET_COUNT);
  const sections: SectionPercentiles[] = PERF_SECTIONS.map((section, idx) => {
    merged.fill(0);
    let count = 0;
    let sumUs = 0;
    let maxUs = 0;
    for (const slot of windows) {
      const slotCount = slot.counts[idx] ?? 0;
      const slotSum = slot.sums[idx] ?? 0;
      const slotMax = slot.maxes[idx] ?? 0;
      count += slotCount;
      sumUs += slotSum;
      if (slotMax > maxUs) maxUs = slotMax;
      const hist = slot.buckets[idx];
      if (hist) {
        for (let b = 0; b < BUCKET_COUNT; b += 1) {
          merged[b] = (merged[b] ?? 0) + (hist[b] ?? 0);
        }
      }
    }
    return {
      section,
      count,
      sumUs,
      maxUs,
      p50Us: percentileFromHist(merged, count, 0.5),
      p95Us: percentileFromHist(merged, count, 0.95),
      p99Us: percentileFromHist(merged, count, 0.99),
    };
  });
  const slowFrames = [...windows[0].slowFrames, ...windows[1].slowFrames]
    .sort((a, b) => b.totalUs - a.totalUs)
    .slice(0, MAX_SLOW_FRAMES);
  return { windowSeconds: 120, clockStepUs: getClockStepUs(), sections, slowFrames };
};

export const resetPerfRing = (): void => {
  clearWindowSlot(windows[0]);
  clearWindowSlot(windows[1]);
  currentWindowId = Math.floor(Date.now() / WINDOW_MS);
  currentSlotIdx = 0;
};
