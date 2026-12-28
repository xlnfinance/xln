import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { COSTS, FORCED_EXIT_GAS } from '../../frontend/src/lib/components/Landing/comparison/comparison';

test('every page takes the gas of a forced exit from one text', () => {
  expect(COSTS.find(cost => cost.title === 'A forced exit costs gas')?.text).toContain(FORCED_EXIT_GAS);
  for (const page of ['LandingPage', 'LandingMachine']) {
    const source = readFileSync(`frontend/src/lib/components/Landing/page/${page}.svelte`, 'utf8');
    expect(source).toContain('forced exits ({FORCED_EXIT_GAS})');
    expect(source).not.toMatch(/\d(?:\.\d+)?M gas/);
  }
});

test('source links on the site lead to the xlnfinance organisation', async () => {
  const wrong: string[] = [];
  for await (const path of new Bun.Glob('frontend/src/**/*.{svelte,ts}').scan('.')) {
    if (readFileSync(path, 'utf8').includes('github.com/xln-finance')) wrong.push(path);
  }
  expect(wrong).toEqual([]);
});
