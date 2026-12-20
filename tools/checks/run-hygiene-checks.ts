/**
 * Unified zero-AI static hygiene runner for TypeScript and Rust.
 * Usage: bun tools/checks/run-hygiene-checks.ts [--report]
 */
import { resolve } from 'node:path';
import { assertCheckEnvironment } from './check-environment';
import { runParityConstantsCheck } from './hygiene/check-parity-constants';
import { runDuplicationCheck } from './hygiene/check-duplication';
import { runDeadEmitsCheck } from './hygiene/check-dead-emits';
import { runRustStaticCheck } from './hygiene/check-rust-static';
import { runAsyncAndBudgetCheck } from './hygiene/check-async-and-budget';

const repoRoot = resolve(import.meta.dir, '../..');
assertCheckEnvironment(repoRoot);

const report = process.argv.includes('--report');
const outcomes = [
  runParityConstantsCheck(repoRoot),
  runDuplicationCheck(repoRoot, { report }),
  runDeadEmitsCheck(repoRoot),
  runRustStaticCheck(repoRoot),
  runAsyncAndBudgetCheck(repoRoot, { report }),
];

let failed = false;
for (const outcome of outcomes) {
  const status = outcome.ok ? 'PASS' : 'FAIL';
  console.log(`${status} ${outcome.name}: ${outcome.summary}`);
  for (const detail of outcome.details) {
    console.log(detail);
  }
  if (!outcome.ok) failed = true;
}

if (failed) process.exit(1);
console.log(`HYGIENE_CHECKS_OK checks=${outcomes.length}`);
