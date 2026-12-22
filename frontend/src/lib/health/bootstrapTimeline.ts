export type BootstrapTimeline = {
  readyHash?: string | null;
  runtimeStateHash?: string | null;
  entityStateHash?: string | null;
  readyAt?: number | null;
  healthPoll?: {
    actualMs?: number | null;
    budgetMs?: number | null;
  };
  backlog?: {
    processing?: boolean;
    runtimeTxs?: number;
    entityInputs?: number;
    jInputs?: number;
    queuedEntityInputCount?: number;
    queuedEntityTxCount?: number;
    total?: number;
  } | null;
  lastEvent?: {
    event?: string;
    stage?: string | null;
    at?: string | null;
    height?: number | null;
  } | null;
  stages?: Array<{
    key: string;
    label: string;
    status: 'done' | 'active' | 'blocked' | 'pending' | 'disabled';
    reason: string;
    budgetMs?: number | null;
    actualMs?: number | null;
    startedAt?: number | null;
    completedAt?: number | null;
    evidence?: Array<{
      label: string;
      value: string | number | boolean | null;
      unit?: string;
    }>;
  }>;
};
