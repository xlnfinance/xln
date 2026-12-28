#!/usr/bin/env bun

/** Runs scenarios of the catalog one after another and publishes a recording of each. */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { deserializeTaggedJson } from '../../../protocol/serialization';
import type { NetworkTrailV1 } from '../../../scenarios/network-trail';
import { getScenario, SCENARIOS } from '../../../scenarios/runner/catalog';
import { publishRecording } from './public-folder';
import { PUBLIC_WORDS } from './public-words';

const SCENARIO_MS = 180_000;
const ids = process.argv.slice(2);
/** These start processes of their own, so the Runtime that runs them has nothing to show: a live run shows the same. */
const OTHER_PROCESSES = new Set(['cross-j', 'mm-mesh']);
const folder = mkdtempSync(join(tmpdir(), 'xln-scenarios-'));
const failed: string[] = [];
try {
  for (const id of ids.length > 0 ? ids : SCENARIOS.map((scenario) => scenario.id).filter((id) => !OTHER_PROCESSES.has(id))) {
    const scenario = getScenario(id);
    if (!scenario) throw new Error(`SCENARIO_UNKNOWN:${id}`);
    const words = PUBLIC_WORDS[id];
    if (!words) throw new Error(`SCENARIO_PUBLIC_WORDS_MISSING:${id}`);
    const file = join(folder, `${id}.trail.json`);
    const run = spawnSync(process.execPath, [resolve(import.meta.dir, '../../../scenarios/run.ts'), id, `--trail=${file}`], { encoding: 'utf8', timeout: SCENARIO_MS, maxBuffer: 1 << 28 });
    if (run.status !== 0) {
      failed.push(id);
      console.error(`SCENARIO_NOT_RECORDED ${id}: ${`${run.stdout}${run.stderr}`.trim().split('\n').slice(-6).join(' | ').slice(0, 900)}`);
      continue;
    }
    const trail = deserializeTaggedJson(readFileSync(file, 'utf8')) as NetworkTrailV1;
    await publishRecording({ id, ...words, kind: trail.cues?.length ? 'story' : 'scenario', runtimes: [{ name: 'network', trail }] });
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
if (failed.length > 0) throw new Error(`SCENARIOS_NOT_RECORDED:${failed.join(',')}`);
