#!/usr/bin/env bun
/** The root commits the site's observations. Its authority comes from the pinned site and the client's local pins. */
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { safeStringify } from '../../../core/protocol/serialization';
import { requireFact } from './catch-up-proof';
import {
  buildDailyManifest, readPreviousManifest, type DailyEntry, type DailyManifest,
} from '../../../core/jurisdiction/adapter/kernel/jurisdiction-root';

async function previousFile(file: string, nowMs: number) {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  // A missed day must not force a new chain of roots. Check the older file at its own observation time.
  return readPreviousManifest(text, nowMs);
}

/** An exclusive sibling prevents overlapping writers. Readers see only a complete verified file. */
export async function storeDailyRoot(file: string, entries: readonly DailyEntry[], nowMs: number): Promise<DailyManifest> {
  const temporary = file + '.pending';
  const output = await open(temporary, 'wx', 0o600);
  let installed = false;
  try {
    const previous = await previousFile(file, nowMs);
    if (previous?.generatedAt.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10)) return previous;
    const next = buildDailyManifest(entries, nowMs, previous);
    await output.writeFile(safeStringify(next) + '\n');
    await output.sync();
    await output.close();
    await rename(temporary, file);
    installed = true;
    return next;
  } finally {
    if (!installed) {
      await output.close();
      await unlink(temporary);
    }
  }
}

if (import.meta.main) {
  const [catalog, file, baseUrl, extra] = Bun.argv.slice(2);
  try {
    requireFact(catalog && file && extra === undefined, 'DAILY_USAGE');
    const nowMs = Date.now();
    const previous = await previousFile(file, nowMs);
    let current: DailyManifest;
    if (previous && previous.generatedAt.slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10)) {
      current = previous;
    } else {
      const { collectDailyEntries } = await import('./daily-rpc');
      const entries = await collectDailyEntries(await readFile(catalog, 'utf8'), baseUrl);
      current = await storeDailyRoot(file, entries, Date.now());
    }
    console.log(safeStringify({ generatedAt: current.generatedAt, root: current.root, count: current.entries.length }));
  } catch (error) {
    // Transport errors may include RPC credentials. The public error contains only a fixed reason code.
    const code = error instanceof Error ? /^XLNC_[A-Z_]+/.exec(error.message)?.[0] : undefined;
    console.error(code ?? 'XLNC_DAILY_COLLECTION_FAILED');
    process.exitCode = 1;
  }
}
