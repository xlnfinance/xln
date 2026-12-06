import { expect, test } from 'bun:test';

import {
  classifyFindings,
  discoverEnvFunctions,
  INTENTIONAL_POLICY_BOUNDARY,
  scanRepository,
  scanSource,
  TAXONOMY_BASELINE_DEBT,
  type TaxonomyRule,
} from '../../scripts/checks/policy/check-exception-taxonomy';

const rules = (file: string, text: string): TaxonomyRule[] =>
  scanSource(file, text).map(finding => finding.rule);

test('comments and string literals are not taxonomy hits', () => {
  const text = `
    const note = "catch {} process.env.NODE_ENV .catch(() => {})";
    // catch {}
    // process.env['NODE_ENV']
    export const keep = (error: unknown): never => {
      throw error;
    };
  `;
  expect(scanSource('core/runtime/frame/clean.ts', text)).toEqual([]);
});

test('empty catch, silent promise handlers, transition env, and bare reject Error fail', () => {
  const text = `
    class FailureDispositionError extends Error {}
    const report = (error: unknown): void => {
      console.error(error);
    };
    const swallow = (): undefined => undefined;
    export const bad = async (work: Promise<void>): Promise<void> => {
      try {
        await work;
      } catch {
        // comment-only catch is still empty
      }
      try {
        await work;
      } catch (error) {
        throw error;
      }
      void work.catch(() => {});
      void work.catch(() => undefined);
      void work.catch(() => null);
      void work.catch(() => { return; });
      void work.catch(swallow);
      void work.catch(report);
      const mode = process.env['NODE_ENV'];
      void mode;
      throw new Error('untyped');
      throw new FailureDispositionError();
    };
  `;
  const findings = scanSource('core/runtime/frame/intake/discard.ts', text);
  expect(findings.map(finding => finding.rule)).toEqual([
    'empty-catch',
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'process-env',
    'raw-reject-throw',
  ]);
  expect(findings.find(finding => finding.rule === 'process-env')?.fn).toBe('mode');
  expect(findings.filter(finding => finding.rule !== 'process-env').every(finding => finding.fn === 'bad')).toBe(true);
});

test('process.env outside a transition file is not a transition read', () => {
  const text = `export const flag = process.env['XLN_P2P_INGRESS_PROFILE'] === '1';`;
  expect(rules('core/runtime/loop/loop-routing.ts', text)).toEqual([]);
  expect(rules('core/runtime/frame/process-profile.ts', text)).toEqual(['process-env']);
  expect(rules('core/runtime/frame/intake/reducer.ts', `export const flag = nodeProcess?.env?.['X'] === '1';`)).toEqual(['process-env']);
  expect(rules('core/account/consensus/proposal/propose.ts', text)).toEqual(['process-env']);
});

test('a logged catch and a named rejection are clean', () => {
  const text = `
    class FailureDispositionError extends Error {
      constructor(readonly code: string) { super(code); }
    }
    export const typed = async (work: Promise<void>): Promise<void> => {
      try {
        await work;
      } catch (error) {
        console.error(error);
        throw new FailureDispositionError('REMOTE_INPUT_REJECTED');
      }
    };
  `;
  expect(scanSource('core/runtime/loop/loop-failure.ts', text)).toEqual([]);
});

test('void console.error is not a swallow, and indirection is', () => {
  const text = `
    import { nodeProcess as proc, readRuntimeEnv as readEnv, rejectFailFast as failFast } from './runtime-process';
    const E = Error;
    const { env } = process;
    const { env: alias } = proc;
    const swallow = (): void => {};
    const report = (error: unknown): void => {
      console.error(error);
    };
    const settle = (work: Promise<void>, handler: (error: unknown) => void): Promise<void> =>
      work.catch(handler);
    export const outer = (work: Promise<void>): void => {
      void work.catch(() => void console.error(work));
      void work['catch'](() => {});
      void work.then(undefined, () => {});
      void work.then(() => undefined);
      void settle(work, () => {});
      void settle(work, report);
      void work.catch(swallow);
      {
        const swallow = (error: unknown): void => {
          console.error(error);
        };
        void work.catch(swallow);
      }
      {
        const swallow = (): void => undefined;
        void work.catch(swallow);
      }
      try {
        void work;
      } catch (error: unknown) {
        return undefined;
      }
      const mode = env['NODE_ENV'];
      const computed = alias[mode];
      void readEnv('XLN_ENTITY_STATE_ROOT_AUDIT');
      void failFast();
      void globalThis.process.env['X'];
      void globalThis['process']['env']['Y'];
      void proc.cpuUsage();
      throw new E('untyped');
      throw new Error('untyped-direct');
    };
  `;
  const findings = scanSource('core/runtime/frame/intake/discard.ts', text);
  expect(findings.map(finding => finding.rule)).toEqual([
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'swallow-promise',
    'empty-catch',
    'process-env',
    'process-env',
    'process-env',
    'process-env',
    'process-env',
    'process-env',
    'raw-reject-throw',
    'raw-reject-throw',
  ]);
  expect(findings.find(finding => finding.fn === 'mode')?.rule).toBe('process-env');
  expect(findings.filter(finding => finding.rule === 'raw-reject-throw').every(finding => finding.fn === 'outer')).toBe(true);
  expect(scanSource('core/runtime/loop/loop-routing.ts', `export const flag = readRuntimeEnv('X');`)).toEqual([]);
  expect(scanSource('core/runtime/frame/intake/reducer.ts', `export const flag = readRuntimeEnv('X');`).map(finding => finding.rule)).toEqual(['process-env']);
  expect(rules('core/runtime/frame/process-profile.ts', 'export const gate = readRuntimeFrameObservation();')).toEqual(['process-env']);
  expect(rules('core/runtime/composition.ts', 'export const gate = readRuntimeFrameObservation();')).toEqual([]);
  const admission = `
    const rejectRuntimeInput = (message: string): never => {
      throw new Error(message);
    };
  `;
  expect(scanSource('core/runtime/frame/intake/admission.ts', admission)).toEqual([
    expect.objectContaining({ rule: 'raw-reject-throw', fn: 'rejectRuntimeInput' }),
  ]);
  expect(scanSource('core/runtime/frame/intake/reducer.ts', admission)).toEqual([]);
});

test('env readers come from the two module bodies, and runtimeProcessEnv is an env object', () => {
  expect([...discoverEnvFunctions()].sort()).toEqual([
    'ingressRejectMode',
    'isRuntimePerfProfileEnabled',
    'readRuntimeEnv',
    'readRuntimeFrameObservation',
    'readRuntimePerfSlowMs',
    'rejectFailFast',
  ]);
  for (const name of [
    'runtimeApplyProfileEnabled',
    'runtimeApplySlowMs',
    'runtimeProcessProfileEnabled',
    'runtimeProcessSlowMs',
    'runtimeFrameLogEnabled',
    'accountCausalTraceEnabled',
    'runtimeIsBrowser',
    'nodeProcess',
    'isProductionRuntime',
    'RUNTIME_FRAME_OBSERVATION_OFF',
  ]) expect(discoverEnvFunctions().has(name)).toBe(false);
  expect(rules('core/runtime/frame/intake/reducer.ts', 'export const gate = runtimeApplyProfileEnabled();')).toEqual([]);
  const unknownGate = `
    import { brandNewGate as gate } from '../../../support/performance/runtime-flags';
    import * as flags from '../../../support/process/runtime-process';
    export const run = (): void => {
      gate();
      flags.brandNewGate();
    };
  `;
  expect(rules('core/runtime/frame/apply.ts', unknownGate)).toEqual([]);
  expect(rules('core/runtime/composition.ts', unknownGate)).toEqual([]);
  expect(rules('core/runtime/frame/intake/reducer.ts', `export const slow = readRuntimePerfSlowMs('X', 1);`)).toEqual(['process-env']);
  const copied = `
    export const copied = (key: string): string | undefined => runtimeProcessEnv?.[key];
    const direct = runtimeProcessEnv['XLN_APPLY'];
  `;
  expect(rules('core/runtime/frame/intake/reducer.ts', copied)).toEqual(['process-env', 'process-env']);
  expect(rules('core/runtime/composition.ts', copied)).toEqual([]);
  expect(rules('core/runtime/frame/apply.ts', `
    import { runtimeProcessEnv as env } from '../../../support/process/runtime-process';
    export const flag = env['XLN_APPLY'];
  `)).toEqual(['process-env']);
  expect(rules('core/runtime/frame/apply.ts', `
    import * as flags from '../../../support/process/runtime-process';
    export const flag = flags.runtimeProcessEnv['XLN_X'];
  `)).toEqual(['process-env']);
  expect(rules('core/runtime/composition.ts', `
    import * as flags from '../../../support/process/runtime-process';
    export const flag = flags.runtimeProcessEnv['XLN_X'];
  `)).toEqual([]);
  expect(rules('core/runtime/frame/apply.ts', `
    import * as flags from '../../../support/process/runtime-process';
    export const run = (): void => { flags.readRuntimeEnv('X'); };
  `)).toEqual([]);
});

test('ingressRejectMode is reported, including the one policy-boundary call', () => {
  const boundary = `
    import { ingressRejectMode as mode } from '../../../support/process/runtime-process';
    const rejectedIngressPolicy = (): string => mode();
  `;
  expect(rules('core/runtime/frame/intake/discard.ts', boundary)).toEqual(['process-env']);
  expect(scanSource('core/runtime/frame/intake/discard.ts', boundary)).toEqual([
    expect.objectContaining({ fn: 'rejectedIngressPolicy', rule: 'process-env' }),
  ]);
  expect(rules('core/runtime/frame/intake/discard.ts', `
    import { ingressRejectMode } from '../../../support/process/runtime-process';
    export const run = (): string => ingressRejectMode();
  `)).toEqual(['process-env']);
  expect(rules('core/runtime/frame/apply.ts', `
    export const run = (): string => ingressRejectMode();
  `)).toEqual(['process-env']);
  expect(rules('core/runtime/frame/apply.ts', `
    import { ingressRejectMode as mode } from '../../../support/process/runtime-process';
    export const run = (): string => mode();
  `)).toEqual(['process-env']);
});

test('Error() without new is a raw reject inside the reject handlers', () => {
  const called = `
    const E = Error;
    export const rejectRuntimeInput = (message: string): never => {
      throw Error(message);
      throw E(message);
    };
  `;
  expect(scanSource('core/runtime/frame/intake/admission.ts', called).map(finding => finding.rule)).toEqual([
    'raw-reject-throw',
    'raw-reject-throw',
  ]);
  expect(scanSource('core/runtime/frame/intake/reducer.ts', called)).toEqual([]);
});

test('the repository scan matches the named out-of-track debt and nothing else', () => {
  const scan = scanRepository(process.cwd());
  expect(scan.unexplained).toEqual([]);
  expect(scan.stale).toEqual([]);
  expect(TAXONOMY_BASELINE_DEBT).toHaveLength(31);
  expect(INTENTIONAL_POLICY_BOUNDARY).toHaveLength(1);
  expect(scan.findings).toHaveLength(32);
  expect(scan.scanned).toBeGreaterThan(400);
  const runtimeHits = scan.findings.filter(finding => finding.file.startsWith('core/runtime/'));
  expect(runtimeHits).toEqual([
    expect.objectContaining({
      file: 'core/runtime/frame/intake/discard.ts',
      fn: 'rejectedIngressPolicy',
      rule: 'process-env',
    }),
  ]);
  const dropped = scan.findings.filter(finding => finding.fn !== 'rejectedIngressPolicy');
  expect(classifyFindings(dropped)).toEqual({
    unexplained: [],
    stale: [...INTENTIONAL_POLICY_BOUNDARY],
  });
}, 20_000);
