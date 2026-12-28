#!/usr/bin/env bun

/** All journals of a finished local stand or HLT run become one recording for the viewer. */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { deserializeTaggedJson } from '../../../protocol/serialization';
import type { NetworkTrailV1 } from '../../../scenarios/network-trail';
import { publishRecording } from './public-folder';
import { findStandRuntimes, type StandRuntime } from './stand-runtimes';

const PARALLEL = 4;
const STORES = ['-wal', '-infra', '-storage-current', '-history-views'] as const;

const record = async (workDir: string, runtime: StandRuntime, output: string): Promise<void> => {
  const copy = mkdtempSync(join(tmpdir(), 'xln-recording-'));
  try {
    for (const store of STORES) {
      const source = join(runtime.dbRoot, `${runtime.runtimeId}${store}`);
      if (existsSync(source)) cpSync(source, join(copy, `${runtime.runtimeId}${store}`), { recursive: true });
    }
    const child = spawn(process.execPath, [join(import.meta.dir, 'record-runtime.ts'), workDir, runtime.name, output], {
      stdio: 'inherit',
      env: {
        ...process.env, XLN_DB_PATH: copy, XLN_RDB_ROOT: copy,
        XLN_JURISDICTIONS_PATH: join(workDir, 'prod-mesh', 'jurisdictions.json'),
      },
    });
    const code = await new Promise<number | null>((done, fail) => { child.once('error', fail); child.once('exit', done); });
    if (code !== 0) throw new Error(`STAND_RUNTIME_RECORDING_FAILED:${runtime.name}:${String(code)}`);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
};

const [workDirArgument, id, title, see] = process.argv.slice(2);
if (!workDirArgument || !id || !title || !see) throw new Error('Usage: record-stand.ts <work-dir> <id> <title> <what a person will see>');
const workDir = resolve(workDirArgument);
const runtimes = findStandRuntimes(workDir, readFileSync(join(workDir, 'secrets', 'mesh-root.seed'), 'utf8').trim());
const trails = mkdtempSync(join(tmpdir(), 'xln-trails-'));
try {
  const waiting = [...runtimes];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let runtime = waiting.shift(); runtime; runtime = waiting.shift()) await record(workDir, runtime, join(trails, runtime.name));
  }));
  await publishRecording({
    id, title, see, kind: 'load',
    runtimes: runtimes.map(({ name }) => ({ name, trail: deserializeTaggedJson(readFileSync(join(trails, name), 'utf8')) as NetworkTrailV1 })),
  });
} finally {
  rmSync(trails, { recursive: true, force: true });
}
