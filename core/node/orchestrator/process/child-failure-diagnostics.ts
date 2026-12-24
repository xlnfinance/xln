import { join } from 'node:path';
import { safeStringify } from '../../../protocol/serialization';
import { writeDurableFileSync } from '../../../support/durable-file-sync';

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

export const persistChildFailureReceipt = (
  diagnosticsDir: string,
  receipt: ChildFailureReceipt,
  uniqueId: string,
): { receiptPath: string; latestPath: string } => {
  const safeName = receipt.name.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
  const timestamp = receipt.recordedAt.replaceAll(/[^0-9TZ]/g, '');
  const receiptPath = join(diagnosticsDir, `${timestamp}-${safeName}-${uniqueId}.json`);
  const latestPath = join(diagnosticsDir, 'last-fatal.json');
  const payload = `${safeStringify(receipt)}\n`;
  writeDurableFileSync(receiptPath, payload);
  if (receipt.action === 'fail-stop') {
    writeDurableFileSync(latestPath, payload);
  }
  return { receiptPath, latestPath };
};
