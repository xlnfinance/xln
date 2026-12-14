import { describe, expect, test } from 'bun:test';

import {
  readRuntimeExceptionSites,
  runtimeExceptionSites,
  scanRuntimeExceptionSites,
} from '../../../scripts/checks/consensus/runtime-exception-sites';

describe('Runtime exception review', () => {
  test('counts throws and reject calls without matching comments, literals or unrelated names', () => {
    const sites = runtimeExceptionSites('source.ts', [
      '// throw new Error("comment")',
      'const diagnostic = "Promise.reject(error)";',
      'function run(error: Error) {',
      '  rejectInput(error);',
      '  if (error) throw error;',
      '  reject(error);',
      '  Promise.reject(error);',
      "  pending['reject'](error);",
      '}',
    ].join('\n'));
    expect(sites.map(site => site.line)).toEqual([5, 6, 7, 8]);
    expect(sites.map(site => site.owner)).toEqual(['run', 'run', 'run', 'run']);
  });

  test('try boundaries distinguish an escaping throw from an identical locally caught throw', () => {
    const sites = runtimeExceptionSites('source.ts', [
      'function submit() {',
      '  if (outside) throw error;',
      '  try {',
      '    queueMicrotask(() => { throw error; });',
      '    throw error;',
      '  } catch (error) { throw error; }',
      '}',
    ].join('\n'));
    expect(sites.map(site => site.caught)).toEqual([false, false, true, false]);
  });

  const sites = readRuntimeExceptionSites();

  test('moving a throw into a local catch requires reviewing the failure path again', () => {
    const changed = sites.map(site => site.owner === 'reconcileKnownBatchTransaction' ? { ...site, caught: !site.caught } : site);
    expect(() => scanRuntimeExceptionSites(changed)).toThrow('fatal j-submit/j-submit.ts');
  });

  test('an added worker throw cannot inherit an existing fatal review', () => {
    const added = runtimeExceptionSites('core/runtime/workers/account/worker.ts', 'throw new Error("unreviewed");');
    expect(() => scanRuntimeExceptionSites([...sites, ...added])).toThrow('fatal workers/account');
  });

  test('changing a decision at equal site count cannot reuse the original review', () => {
    const changed = sites.map(site => site.expression.startsWith('throw rejectFailure(')
      ? { ...site, expression: site.expression.replace('rejectFailure(', 'retryFailure(') }
      : site);
    expect(() => scanRuntimeExceptionSites(changed)).toThrow('drop swap-cmd/swap-command-plan.ts');
  });

  test('a newly encountered path cannot silently join the open set', () => {
    const added = runtimeExceptionSites('core/runtime/unknown.ts', 'throw error;');
    expect(() => scanRuntimeExceptionSites([...sites, ...added])).toThrow('Unreviewed: core/runtime/unknown.ts:1');
  });

  test('line number drift keeps the original review valid', () => {
    expect(() => scanRuntimeExceptionSites(sites.map(site => ({ ...site, line: site.line + 1 })))).not.toThrow();
  });
});
