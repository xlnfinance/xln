import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  requireArray, requireBoundaryInteger, requireBoundaryRecord, requireString,
} from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import { errorMessage } from '../../../support/boundary-guards';
import { writeDurableFileSync } from '../../../support/durable-file-sync';
import { createStructuredLogger } from '../../../support/logger';
import type { ChildFailureHistory } from './child-recovery-policy';

/** The first receipt shows how a cause began, the last ones how it looks now. Between them only the count stays. */
const LAST_RECEIPTS_PER_CAUSE = 20;

const meshLog = createStructuredLogger('mesh.orchestrator');

export type ChildFailureReceipt = {
  schema: 'xln-child-failure-v1';
  recordedAt: string;
  role: 'hub' | 'market-maker' | 'orchestrator' | 'custody';
  name: string;
  pid: number | null;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
  reasonCode: string;
  fingerprint: string;
  identicalFailureCount: number;
  action: 'recover' | 'fail-stop';
  backoffMs: number;
  startedAt: number | null;
  exitedAt: number;
  reset: unknown;
  codeFingerprint: unknown;
  lastHealth: unknown;
  lastInfo: unknown;
  recentStdout: string[];
  recentStderr: string[];
};

type FailureCause = {
  name: string;
  reasonCode: string;
  count: number;
  firstAt: number;
  receipts: { file: string; at: number }[];
};

const failureCountsPath = (diagnosticsDir: string): string => join(diagnosticsDir, 'failure-counts.json');

const parseFailureCause = (value: unknown): FailureCause => {
  const code = 'CHILD_FAILURE_COUNTS_INVALID';
  const cause = requireBoundaryRecord(value, code);
  return {
    name: requireString(cause['name'], code),
    reasonCode: requireString(cause['reasonCode'], code),
    count: requireBoundaryInteger(cause['count'], code),
    firstAt: requireBoundaryInteger(cause['firstAt'], code),
    receipts: requireArray(cause['receipts'], code).map(item => {
      const receipt = requireBoundaryRecord(item, code);
      return { file: basename(requireString(receipt['file'], code)), at: requireBoundaryInteger(receipt['at'], code) };
    }),
  };
};

/** Failure causes by fingerprint. A damaged file costs the old counts, never the start or the next receipt. */
const readFailureCauses = (diagnosticsDir: string): Record<string, FailureCause> => {
  const path = failureCountsPath(diagnosticsDir);
  if (!existsSync(path)) return {};
  try {
    const causes = requireBoundaryRecord(JSON.parse(readFileSync(path, 'utf8')), 'CHILD_FAILURE_COUNTS_INVALID');
    return Object.fromEntries(Object.entries(causes).map(([fingerprint, cause]) =>
      [fingerprint, parseFailureCause(cause)]));
  } catch (error) {
    meshLog.error('child.failure_counts_unreadable', { path, error: errorMessage(error) });
    return {};
  }
};

/** What a new process knows of earlier failures, so that a crash loop does not start its count again with it. */
export const readChildFailureHistory = (diagnosticsDir: string): ChildFailureHistory =>
  Object.fromEntries(Object.entries(readFailureCauses(diagnosticsDir)).map(([fingerprint, { receipts }]) =>
    [fingerprint, receipts.map(({ at }) => at)]));

/** Count the failure, and delete the receipt it pushes out before its own takes the space. */
const countFailure = (diagnosticsDir: string, receipt: ChildFailureReceipt, file: string): void => {
  const causes = readFailureCauses(diagnosticsDir);
  const at = Date.parse(receipt.recordedAt);
  const known = causes[receipt.fingerprint];
  const receipts = [...known?.receipts ?? [], { file, at }];
  const dropped = receipts.splice(1, receipts.length - 1 - LAST_RECEIPTS_PER_CAUSE);
  for (const old of dropped) rmSync(join(diagnosticsDir, old.file), { force: true });
  causes[receipt.fingerprint] = {
    name: receipt.name,
    reasonCode: receipt.reasonCode,
    count: (known?.count ?? 0) + 1,
    firstAt: known?.firstAt ?? at,
    receipts,
  };
  writeDurableFileSync(failureCountsPath(diagnosticsDir), `${safeStringify(causes)}\n`);
};

export const persistChildFailureReceipt = (
  diagnosticsDir: string,
  receipt: ChildFailureReceipt,
  uniqueId: string,
): { receiptPath: string; latestPath: string } => {
  const safeName = receipt.name.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = receipt.recordedAt.replaceAll(/[^0-9TZ]/g, '');
  const file = `${timestamp}-${safeName}-${uniqueId}.json`;
  const receiptPath = join(diagnosticsDir, file);
  const latestPath = join(diagnosticsDir, 'last-fatal.json');
  const payload = `${safeStringify(receipt)}\n`;
  countFailure(diagnosticsDir, receipt, file);
  writeDurableFileSync(receiptPath, payload);
  if (receipt.action === 'fail-stop') {
    writeDurableFileSync(latestPath, payload);
  }
  return { receiptPath, latestPath };
};
