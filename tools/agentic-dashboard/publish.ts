#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { collectAgenticDashboardData } from './collect';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const OUT_DIR = join(REPO_ROOT, '.logs', 'agentic-dashboard');
const DATA_PATH = join(OUT_DIR, 'data.json');
const HTML_PATH = join(import.meta.dir, 'index.html');
const PUSH = process.argv.includes('--push');

const runRemoteUpload = (remotePath: string, bytes: Buffer): void => {
  const tmpPath = `${remotePath}.tmp.${Date.now()}`;
  const cmd = `mkdir -p /root/xln/frontend/build/agentic && cat > ${tmpPath} && chmod 644 ${tmpPath} && mv -f ${tmpPath} ${remotePath}`;
  const res = spawnSync('/Users/ra/.ssh/cm/x.sh', [cmd], {
    input: bytes,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`AGENTIC_PUSH_FAILED:${remotePath}:${res.stderr.toString('utf8').slice(0, 300)}`);
  }
};

const main = async (): Promise<void> => {
  mkdirSync(OUT_DIR, { recursive: true });
  const payload = await collectAgenticDashboardData();
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(DATA_PATH, serialized, 'utf8');
  console.log(`AGENTIC_DATA_WRITTEN path=${DATA_PATH} bytes=${serialized.length} todos=${payload.todos.length} candidate=${payload.candidateSha}`);

  if (PUSH) {
    runRemoteUpload('/root/xln/frontend/build/agentic/index.html', readFileSync(HTML_PATH));
    runRemoteUpload('/root/xln/frontend/build/agentic/data.json', Buffer.from(serialized, 'utf8'));
    console.log('AGENTIC_PUSH_OK url=https://xln.finance/agentic');
  }
};

await main();
