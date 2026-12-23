import { resolve } from 'node:path';
import type { QaCandidateIdentity } from './candidate';
import type { QaSeveritySignal } from './severity';

export type QaSlowStep = {
  label: string;
  ms: number;
  startMs?: number;
  endMs?: number;
};

type QaAuthoredScenarioStep = {
  title: string;
  text: string;
  ms?: number;
  startMs?: number;
  endMs?: number;
};

export type QaScenarioMetadata = {
  summary10w: string | null;
  steps: QaAuthoredScenarioStep[];
  owner: string | null;
  severityPolicy: string | null;
};

export type QaArtifactKind = 'video' | 'image' | 'trace' | 'json' | 'text' | 'archive' | 'other';
export type QaArtifactSensitivity = 'public' | 'internal' | 'secret-bearing';

export type QaArtifact = {
  name: string;
  relativePath: string;
  sizeBytes: number;
  kind: QaArtifactKind;
  sensitivity: QaArtifactSensitivity;
  contentType: string;
  url?: string;
};

export type QaPhaseTimings = {
  preflight: number;
  anvilBoot: number;
  apiBoot: number;
  apiHealthy: number;
  viteBoot: number;
  playwright: number;
};

export type QaPhaseKey = keyof QaPhaseTimings;

export const QA_PHASE_WATERFALL_ORDER = [
  'preflight',
  'anvilBoot',
  'apiBoot',
  'apiHealthy',
  'viteBoot',
  'playwright',
] as const satisfies readonly QaPhaseKey[];

export type QaCodeFingerprint = {
  gitHead: string | null;
  gitBranch: string | null;
  gitStatus: string;
  dirty: boolean;
  codeHash: string;
  buildInputHash?: string;
  computedAt: number;
  trackedFileCount: number;
  trackedBytes: number;
};

export type QaPerfChildSample = {
  name: string;
  pid: number;
  cpuPct: number;
  memPct: number;
  rssKb: number;
};

export type QaPerfSample = {
  ts: number;
  load1: number;
  load5: number;
  load15: number;
  freeMemBytes: number;
  totalMemBytes: number;
  runnerRssBytes: number;
  children: QaPerfChildSample[];
};

export type QaPerfSummary = {
  sampleCount: number;
  avgLoad1: number;
  peakLoad1: number;
  minFreeMemBytes: number;
  maxRunnerRssBytes: number;
  maxChildCpuPct: number;
  maxChildRssKb: number;
  samples: QaPerfSample[];
};

export type QaBrowserIssueType = 'console' | 'pageerror' | 'requestfailed' | 'http';

export type QaBrowserIssueSeverity = 'error' | 'warning';

export type QaBrowserIssue = {
  type: QaBrowserIssueType;
  severity: QaBrowserIssueSeverity;
  message: string;
  url: string | null;
  method: string | null;
  status: number | null;
  testId: string | null;
  timestamp: number;
};

export type QaBrowserHealthSummary = {
  issueCount: number;
  errorCount: number;
  warningCount: number;
  networkFailureCount: number;
  httpErrorCount: number;
} & QaSeveritySignal;

export type QaFailureClass = 'assertion' | 'infra' | 'timeout' | 'flake' | 'crash' | 'security' | 'unknown';

export type QaBenchmarkStatus = 'ok' | 'faster' | 'slower' | 'mixed' | 'insufficient';

export type QaBenchmarkMetricDelta = {
  metric: string;
  label: string;
  unit: 'ms' | 'load' | 'percent' | 'kb' | 'bytes';
  current: number;
  baseline: number;
  delta: number;
  deltaPct: number;
  thresholdPct: number;
  verdict: 'ok' | 'faster' | 'slower';
};

export type QaBenchmarkComparison = {
  status: QaBenchmarkStatus;
  suiteKey: string;
  suiteLabel: string;
  comparedRunId: string | null;
  comparedGitHead: string | null;
  comparedCodeHash: string | null;
  sameGitHead: boolean | null;
  sameCodeHash: boolean | null;
  reason: string;
  metrics: QaBenchmarkMetricDelta[];
  likelyCauses: string[];
} & QaSeveritySignal;

export type QaRunTimingSummary = {
  avgShardMs: number | null;
  maxShardMs: number | null;
  bootstrapMs: number | null;
  apiHealthyMs: number | null;
  playwrightMs: number | null;
  phaseP95: QaPhaseTimings | null;
};

export type QaTestCategory = 'functional' | 'resilience';
export type QaRunTestCategory = QaTestCategory | 'mixed' | 'unknown';

export type QaFailureCapsule = {
  version: 1;
  reportPath: string;
  file: string;
  title: string;
  line: number;
  column: number;
  project: string;
  error: string;
  stack: string | null;
  attachments: Array<{
    name: string;
    contentType: string;
    path: string | null;
  }>;
  rerunCommand: string;
};

export type QaShardManifest = {
  candidateId?: string;
  gateConfigHash?: string;
  shard: number;
  portBase?: number | null;
  status: 'passed' | 'failed' | 'cancelled' | 'unknown';
  resultClass?: 'passed' | 'playwright' | 'runtime-fatal' | 'startup' | 'runner' | 'cancelled';
  durationMs: number | null;
  handle: string | null;
  description: string | null;
  scenario: QaScenarioMetadata | null;
  target: string | null;
  title: string | null;
  tags?: string[];
  testCategory?: QaTestCategory;
  requireMarketMaker: boolean | null;
  logRelativePath: string | null;
  logTail: string | null;
  error: string | null;
  diagnostics?: string[];
  failureCapsule?: QaFailureCapsule | null;
  failureCapsuleRelativePath?: string | null;
  failureClass: QaFailureClass | null;
  phaseMs: QaPhaseTimings | null;
  perf?: QaPerfSummary;
  browserIssues?: QaBrowserIssue[];
  browserHealth?: QaBrowserHealthSummary;
  timelineSteps: QaSlowStep[];
  slowSteps: QaSlowStep[];
  artifacts: QaArtifact[];
  hasVideo: boolean;
  hasTrace: boolean;
} & QaSeveritySignal;

export type QaRunManifest = {
  manifestVersion: number;
  candidate?: QaCandidateIdentity;
  gateConfig?: Record<string, unknown>;
  runId: string;
  createdAt: number;
  completedAt: number | null;
  status: 'passed' | 'failed' | 'unknown';
  testCategory?: QaRunTestCategory;
  totalMs: number | null;
  code?: QaCodeFingerprint;
  perf?: QaPerfSummary;
  browserHealth?: QaBrowserHealthSummary;
  benchmark?: QaBenchmarkComparison;
  totalShards: number;
  passedShards: number;
  failedShards: number;
  cancelledShards?: number;
  primaryFailureShard?: number | null;
  primaryFailureCapsule?: QaFailureCapsule | null;
  failureClasses?: QaFailureClass[];
  args?: Record<string, unknown> | null;
  shards: QaShardManifest[];
} & QaSeveritySignal;

export type QaShardManifestDraft = Omit<QaShardManifest, keyof QaSeveritySignal> &
  Partial<QaSeveritySignal>;

export type QaRunManifestDraft = Omit<QaRunManifest, keyof QaSeveritySignal | 'shards'> &
  Partial<QaSeveritySignal> & {
    shards: QaShardManifestDraft[];
  };

export const QA_RUN_MANIFEST_VERSION = 5;

export type QaShardFailureInput = Pick<QaShardManifest, 'status' | 'error' | 'logTail'> & {
  browserIssues?: QaBrowserIssue[];
};

// QA run evidence (per-run artifacts + the history DB) lives under QA_EVIDENCE_ROOT so
// it can be pinned to a persistent location on prod — outside the git checkout that
// the canonical platform deploy hard-resets/cleans — while defaulting to local .logs for dev.
// Curated story screenshots stay tracked in-repo and ship with the code deploy, so
// their root is intentionally left relative to the checkout.
const QA_EVIDENCE_ROOT = process.env['QA_EVIDENCE_ROOT']
  ? resolve(process.env['QA_EVIDENCE_ROOT'])
  : resolve(process.cwd(), '.logs');
export const QA_HISTORY_DB_PATH = resolve(QA_EVIDENCE_ROOT, 'qa-history.sqlite');
