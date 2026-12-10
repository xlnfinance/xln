import type { XLNModule } from './runtime-module';

const hasOwn = Object.prototype.hasOwnProperty;

const REQUIRED_BOOTSTRAP_FUNCTIONS = [
  'main',
  'processRuntime',
  'registerRuntimePublishedCallback',
  'enqueueRuntimeInput',
  'extractEntityId',
  'parseReplicaKey',
  'getEntityShortId',
  'formatTokenAmount',
] as const satisfies readonly (keyof XLNModule)[];

export function isXLNModuleLoaded(module: unknown): module is XLNModule {
  if (typeof module !== 'object' || module === null || Array.isArray(module)) return false;

  const candidate = module as Record<string, unknown>;
  try {
    return REQUIRED_BOOTSTRAP_FUNCTIONS.every(
      (exportName) => hasOwn.call(candidate, exportName) && typeof candidate[exportName] === 'function',
    );
  } catch {
    return false;
  }
}
