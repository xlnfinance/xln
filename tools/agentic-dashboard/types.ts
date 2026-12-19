export type WindowKey = '1h' | '6h' | '24h';

export type TodoStatus = 'closed' | 'in_progress' | 'open';

export type DomainBucket = Readonly<{
  id: string;
  domain: string;
  paths: string;
  summary: string;
  tokens: number;
  tokenPct: number;
  activeMinutes: number;
  timePct: number;
  steps: number;
  filesTouched: number;
}>;

export type WindowTelemetry = Readonly<{
  label: string;
  hours: number;
  totalTokens: number;
  activeMinutes: number;
  idleMinutes: number;
  steps: number;
  commits: number;
  buckets: readonly DomainBucket[];
}>;

export type TodoItem = Readonly<{
  id: string;
  title: string;
  domain: string;
  status: TodoStatus;
  percent: number;
  summary: string;
  commit?: string;
  verification?: string;
  quorumSigners: readonly string[];
}>;

export type QuorumRoundRecord = Readonly<{
  commit: string;
  timestamp: string;
  opus: string;
  grok: string;
  neon: string;
  astra: string;
  outcome: string;
  note: string;
}>;

export type TimingBar = Readonly<{
  name: string;
  category: string;
  seconds: number;
}>;

export type RootCauseDiagnostic = Readonly<{
  title: string;
  cost: string;
  diagnosis: string;
  structuralFix: string;
}>;

export type StageBreakdownRow = Readonly<{
  label: string;
  seconds: number;
  pct: number;
}>;

export type AgenticDashboardPayload = Readonly<{
  generatedAt: string;
  hostMachine: string;
  candidateSha: string;
  deployedSha: string;
  globalPercent: number;
  stagePercent: number;
  activeStage: string;
  missionBrief: Readonly<{
    headline: string;
    paragraphs: readonly string[];
    currentFocus: readonly string[];
    rootCauseDiagnostics: readonly RootCauseDiagnostic[];
    astraRecipe: Readonly<{
      status: string;
      cliVersion: string;
      smokeResult: string;
      command: string;
      savingsNote: string;
    }>;
  }>;
  liveHealth: Readonly<{
    siteUrl: string;
    coreOk: boolean;
    systemOk: boolean;
    openIncidents: number;
    hubsOnline: number;
    xlncBlock: number;
    ciSummary: string;
  }>;
  windows: Readonly<Record<WindowKey, WindowTelemetry>>;
  testProfile: Readonly<{
    gateName: string;
    gateCommit: string;
    totalSeconds: number;
    totalTests: number;
    invariantAssertions: number;
    stageBreakdown: readonly StageBreakdownRow[];
    slowestTests: readonly TimingBar[];
    slowestChecks: readonly TimingBar[];
    coreScenariosWallSeconds: number;
    coreScenariosPassed: number;
  }>;
  quorumHistory: readonly QuorumRoundRecord[];
  todos: readonly TodoItem[];
}>;
