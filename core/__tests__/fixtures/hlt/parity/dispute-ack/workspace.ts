/** Only the controlling stand may open these private, synthetic databases. */
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { inheritedStandLock } from '../../../../../../tools/stand-lock';

export const repository = resolve(import.meta.dir, '../../../../../..');
export const modes = ['split', 'same-frame', 'sequential'] as const;
export type Mode = typeof modes[number];

export const requireLease = () => {
  const lease = inheritedStandLock();
  assert(lease, 'Run dispute-ack/run.ts through bun run stand:run');
  return lease;
};

export const outsideRepository = (path: string): string => {
  const root = realpathSync(path);
  const rel = relative(realpathSync(repository), root);
  assert(rel === '..' || rel.startsWith('..' + sep), 'Test storage must be outside the repository');
  return root;
};

export const caseDirectory = (stage: 'record' | 'replay'): { root: string; mode: Mode; frames: 1 | 2 } => {
  requireLease();
  const arg = process.argv[2];
  assert(arg, 'Use dispute-ack/run.ts');
  const root = outsideRepository(arg);
  const mode = modes.find(name => name === basename(root));
  assert(mode, 'Unknown dispute/ACK schedule');
  assert(basename(dirname(root)).startsWith('xln-dispute-ack-'), 'Expected an isolated fixture');
  const db = stage === 'record' ? join(root, 'prod-mesh', 'h1') : join(root, 'replay', 'db');
  assert.equal(process.env['XLN_DB_PATH'], db);
  assert.equal(process.env['XLN_RDB_ROOT'], db);
  assert.equal(process.env['XLN_JURISDICTIONS_PATH'], join(root, 'prod-mesh', 'jurisdictions.json'));
  return { root, mode, frames: mode === 'sequential' ? 2 : 1 };
};
