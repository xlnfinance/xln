import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  requireArray, requireBoundaryInteger, requireBoundaryRecord, requireString,
} from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import { errorMessage } from '../../../support/boundary-guards';
import { writeDurableFileSync } from '../../../support/durable-file-sync';
import { createStructuredLogger } from '../../../support/logger';
import { isInsideFailureWindow, type ChildFailureHistory } from './child-recovery-policy';

/** The first receipt shows how a cause began, the last ones how it looks now. Between them only the count stays. */
const LAST_RECEIPTS_PER_CAUSE = 20;
/**
 * A text with a changing number makes each failure a cause of its own. The first cause and the newest ones keep their
 * receipts. Past this bound a cause keeps only its count and times, and these only while they can lead to a fail-stop.
 */
const MAX_CAUSES_WITH_RECEIPTS = 20;
/** Holds the counts of causes that were let go, and receipts that no counter names: those of an older version. */
const OTHER_CAUSES = 'other-causes';
const RECEIPT_NAME = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z-.*\.json$/;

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

/** `file` is null once the receipt is deleted and only the time of the failure still counts. */
type FailureEntry = { file: string | null; at: number };

type FailureCause = {
  name: string;
  reasonCode: string;
  count: number;
  firstAt: number;
  receipts: FailureEntry[];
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
      return {
        file: receipt['file'] === null ? null : basename(requireString(receipt['file'], code)),
        at: requireBoundaryInteger(receipt['at'], code),
      };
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

const deleteReceipts = (diagnosticsDir: string, entries: readonly FailureEntry[]): void => {
  for (const { file } of entries) if (file !== null) rmSync(join(diagnosticsDir, file), { force: true });
};

const keepFirstAndLast = (diagnosticsDir: string, entries: readonly FailureEntry[]): FailureEntry[] => {
  const kept = [...entries];
  deleteReceipts(diagnosticsDir, kept.splice(1, kept.length - 1 - LAST_RECEIPTS_PER_CAUSE));
  return kept;
};

/** Receipts in the directory that no cause names, oldest first. */
const findUncountedReceipts = (diagnosticsDir: string, causes: Record<string, FailureCause>): FailureEntry[] => {
  if (!existsSync(diagnosticsDir)) return [];
  const counted = new Set(Object.values(causes).flatMap(({ receipts }) => receipts.map(({ file }) => file)));
  return readdirSync(diagnosticsDir)
    .filter(file => !counted.has(file))
    .map(file => ({ file, at: Date.parse(file.replace(RECEIPT_NAME, '$1-$2-$3T$4:$5:$6.$7Z')) }))
    .filter(({ file, at }) => RECEIPT_NAME.test(file) && Number.isSafeInteger(at))
    .sort((left, right) => left.at - right.at);
};

const addToOtherCauses = (
  diagnosticsDir: string,
  causes: Record<string, FailureCause>,
  added: Omit<FailureCause, 'name' | 'reasonCode'>,
): void => {
  const known = causes[OTHER_CAUSES];
  causes[OTHER_CAUSES] = {
    name: 'any',
    reasonCode: 'OTHER_CAUSES',
    count: (known?.count ?? 0) + added.count,
    firstAt: Math.min(known?.firstAt ?? added.firstAt, added.firstAt),
    receipts: keepFirstAndLast(diagnosticsDir, [...known?.receipts ?? [], ...added.receipts]),
  };
};

const lastFailureAt = ({ receipts, firstAt }: FailureCause): number => receipts.at(-1)?.at ?? firstAt;

/** Leaves the receipts of the current cause, of the first one and of the newest others. */
const boundCauses = (
  diagnosticsDir: string,
  causes: Record<string, FailureCause>,
  current: string,
  nowMs: number,
): void => {
  const pastBound = Object.entries(causes)
    .filter(([fingerprint]) => fingerprint !== current && fingerprint !== OTHER_CAUSES)
    .sort(([, left], [, right]) => left.firstAt - right.firstAt)
    .slice(1)
    .sort(([, left], [, right]) => lastFailureAt(right) - lastFailureAt(left))
    .slice(MAX_CAUSES_WITH_RECEIPTS - 2);
  for (const [fingerprint, cause] of pastBound) {
    deleteReceipts(diagnosticsDir, cause.receipts);
    if (isInsideFailureWindow(lastFailureAt(cause), nowMs)) {
      causes[fingerprint] = { ...cause, receipts: cause.receipts.map(({ at }) => ({ file: null, at })) };
    } else {
      delete causes[fingerprint];
      addToOtherCauses(diagnosticsDir, causes, { ...cause, receipts: [] });
    }
  }
};

/** Count the failure, and delete the receipts it pushes out before its own takes the space. */
const countFailure = (diagnosticsDir: string, receipt: ChildFailureReceipt, file: string): void => {
  const causes = readFailureCauses(diagnosticsDir);
  const uncounted = findUncountedReceipts(diagnosticsDir, causes);
  const [oldest] = uncounted;
  if (oldest) {
    addToOtherCauses(diagnosticsDir, causes, { count: uncounted.length, firstAt: oldest.at, receipts: uncounted });
  }
  const at = Date.parse(receipt.recordedAt);
  const known = causes[receipt.fingerprint];
  causes[receipt.fingerprint] = {
    name: receipt.name,
    reasonCode: receipt.reasonCode,
    count: (known?.count ?? 0) + 1,
    firstAt: known?.firstAt ?? at,
    receipts: keepFirstAndLast(diagnosticsDir, [...known?.receipts ?? [], { file, at }]),
  };
  boundCauses(diagnosticsDir, causes, receipt.fingerprint, at);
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
