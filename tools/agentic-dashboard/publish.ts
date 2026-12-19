#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { readGateSource } from '../../core/scripts/release/gate-child-process';
import { collectEvidence } from './collect';

// Local preparation only. Publishing evidence never changes the page or starts a deployment.
const [input, ...extra] = process.argv.slice(2);
if (!input || input.startsWith('-') || extra.length)
  throw new Error('Usage: bun tools/agentic-dashboard/publish.ts <receipt-directory>');
const root = resolve(import.meta.dir, '../..');
if (process.cwd() !== root) throw new Error('Run from the XLN repository root');
const { head, tree, dirty } = readGateSource();
if (dirty) throw new Error('Dirty release paths');
const read = (name: string) => {
  const path = join(input, name);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};
const report = read('gate.json');
const votes = Object.fromEntries(['opus', 'grok', 'neon', 'astra'].map(seat => [seat, read(seat + '.out')]));
if (!report && Object.values(votes).every(v => v === undefined)) throw new Error('No receipts');
const data = collectEvidence(head, tree, report, votes);
const directory = join(root, '.logs', 'agentic-dashboard', head);
mkdirSync(directory, { recursive: true });
const sha256 = createHash('sha256').update(JSON.stringify(data)).digest('hex');
const output = join(directory, sha256 + '.json');
const temporary = output + '.tmp';
writeFileSync(temporary, JSON.stringify({ sha256, data }) + '\n', { flag: 'wx' });
renameSync(temporary, output);
console.log(output);
