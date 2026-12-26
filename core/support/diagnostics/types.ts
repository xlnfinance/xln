/**
 * Shared types for the AI-native diagnostics feed and rolling latency ring.
 * Closed unions keep diagnostics payloads bounded and deterministic to inspect.
 */

export const PERF_SECTIONS = [
  'ingress',
  'decode',
  'accountStep',
  'hanko',
  'stateRoot',
  'storageLoad',
  'books',
  'entityStep',
  'walFsync',
  'p2pSend',
  'jWatch',
  'jSubmit',
] as const;

export type PerfSection = (typeof PERF_SECTIONS)[number];

export type ErrorPartition = 'fatal' | 'rejected' | 'fault';

export type ReproRef = Readonly<{
  runtimeId?: string;
  entityId?: string;
  height?: number;
  code?: string;
}>;

export type ErrorBundle = Readonly<{
  fingerprint: string;
  partition: ErrorPartition;
  severity: 'warn' | 'error' | 'fatal';
  scope: string;
  message: string;
  code: string;
  detail?: string;
  stack?: string;
  firstAt: string;
  lastAt: string;
  count: number;
  fields: Record<string, unknown>;
  repro?: ReproRef;
}>;

export type SeenLine = Readonly<{
  kind: 'seen';
  fingerprint: string;
  partition: ErrorPartition;
  scope: string;
  message: string;
  code: string;
  at: string;
  bootId: string;
}>;

export type BootRecord = Readonly<{
  kind: 'boot';
  bootId: string;
  at: string;
  cleanShutdown: boolean;
  clockStepUs: number;
  pid: number;
}>;

export type SlowFrameRecord = Readonly<{
  height: number;
  totalUs: number;
  at: number;
}>;

export type SectionPercentiles = Readonly<{
  section: PerfSection;
  count: number;
  sumUs: number;
  maxUs: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
}>;

export type PerfReport = Readonly<{
  windowSeconds: number;
  clockStepUs: number;
  sections: SectionPercentiles[];
  slowFrames: SlowFrameRecord[];
}>;
