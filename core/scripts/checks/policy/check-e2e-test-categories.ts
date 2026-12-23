#!/usr/bin/env bun

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { catalogProblems } from '../../../qa/flow/catalog';
import {
  formatQaTestCategoryViolations,
  inspectQaTestCategory,
} from '../../../qa/test-categories';
import { listPlaywrightTestMetadata } from '../../e2e/harness/playwright-test-metadata';

const listSpecs = (root: string): string[] => {
  const specs: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith('.spec.ts')) specs.push(path);
    }
  };
  visit(root);
  return specs.sort();
};

const mainSpecs = listSpecs('tests');
const frontendSpecs = listSpecs('frontend/tests');
const walletSpecs = listSpecs('ui/tests');
const mainTests = await listPlaywrightTestMetadata(mainSpecs);
const frontendTests = await listPlaywrightTestMetadata(frontendSpecs, {
  profile: 'brainvault',
  project: 'brainvault',
});
const walletTests = await listPlaywrightTestMetadata(walletSpecs, {
  cwd: 'ui',
  project: 'chromium',
});
const tests = [...mainTests, ...frontendTests, ...walletTests];
const violations = tests.flatMap((test) => {
  const violation = inspectQaTestCategory(test);
  return violation ? [violation] : [];
});

if (tests.length === 0) throw new Error('QA_E2E_CATEGORY_GATE_NO_TESTS');
if (violations.length > 0) {
  throw new Error(
    `QA_E2E_CATEGORY_GATE_FAILED:${violations.length}/${tests.length}\n${formatQaTestCategoryViolations(violations)}`,
  );
}

// Every browser spec belongs to a user flow on the QA page, or says why it is not one.
const problems = catalogProblems([...mainSpecs, ...frontendSpecs, ...walletSpecs], tests);
if (problems.length > 0) throw new Error(`QA_FLOW_CATALOG_FAILED\n${problems.join('\n')}`);

console.log(`QA_E2E_CATEGORY_GATE_OK tests=${tests.length} functional=${tests.filter(test => test.tags.includes('@functional')).length} resilience=${tests.filter(test => test.tags.includes('@resilience')).length}`);
