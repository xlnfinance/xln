#!/usr/bin/env bun

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const docPath = resolve(root, 'docs/runtime/overview.md');
const source = readFileSync(docPath, 'utf8');

const runtimePaths = [...source.matchAll(/`(core\/[A-Za-z0-9_./-]+(?:\.ts|\/))`/g)]
  .map((match) => match[1]!);
const docLinks = [...source.matchAll(/\]\((\.\/[A-Za-z0-9_./-]+\.md)\)/g)]
  .map((match) => match[1]!);

if (runtimePaths.length < 20) {
  throw new Error(`RUNTIME_DOC_PATH_COVERAGE_TOO_SMALL:${runtimePaths.length}`);
}

const missingRuntimePaths = runtimePaths.filter((path) => !existsSync(resolve(root, path)));
const missingDocLinks = docLinks.filter((path) => !existsSync(resolve(dirname(docPath), path)));
const missing = [...missingRuntimePaths, ...missingDocLinks];

if (missing.length > 0) {
  throw new Error(`RUNTIME_DOC_PATH_MISSING:\n${missing.map((path) => `- ${path}`).join('\n')}`);
}

// An operator copies these commands during an incident: every file and pm2 process they name must exist.
const readText = (path: string): string => readFileSync(resolve(root, path), 'utf8');
const startScripts = ['scripts/deployment/deploy-platform.sh', 'scripts/operations/mainnet-release.sh'].map(readText).join('\n');
const wrongCommands = [
  'docs/debug.md',
  'docs/deployment/deployment.md',
  'docs/deployment/ops-runbook.md',
  'docs/runtime/recovery.md',
  'docs/runtime/watchtower.md',
].flatMap((doc) => {
  const text = readText(doc);
  const files = [...text.matchAll(/(?<![\w./-])(?:core|custody|scripts|tools)\/[\w./-]+\.(?:cjs|sh|ts)\b/g)].map(([path]) => path)
    .filter((path) => !existsSync(resolve(root, path)) && !existsSync(resolve(root, 'jurisdictions', path)));
  const processes = [...text.matchAll(/pm2 (?:delete|logs|restart|stop) (xln[\w-]*)/g)].map((match) => match[1]!)
    .filter((name) => !startScripts.includes(`--name ${name} `));
  return [...files, ...processes].map((name) => `- ${doc}: ${name}`);
});
if (wrongCommands.length > 0) throw new Error(`OPERATOR_DOC_COMMAND_WRONG:\n${wrongCommands.join('\n')}`);

console.log(`RUNTIME_DOC_PATHS_OK runtime=${runtimePaths.length} docs=${docLinks.length}`);
