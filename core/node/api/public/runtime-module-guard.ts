import { isRecord } from '../../../support/boundary-guards';
import type { XLNModule } from './runtime-module';

const REQUIRED_BOOTSTRAP_FUNCTIONS = [
  'main',
  'processRuntime',
  'registerRuntimePublishedCallback',
  'enqueueRuntimeInput',
  'createEmptyEnv',
  'loadEnvFromDB',
  'closeRuntimeDb',
  'closeInfraDb',
  'startP2P',
  'getP2P',
  'EmbeddedRuntimeAdapter',
  'RemoteRuntimeAdapter',
  'extractEntityId',
  'parseReplicaKey',
  'getEntityShortId',
  'formatTokenAmount',
  'deriveDelta',
  'safeStringify',
] as const satisfies readonly (keyof XLNModule)[];

export function isXLNModuleLoaded(module: unknown): module is XLNModule {
  if (!isRecord(module)) return false;
  const schema = module['RUNTIME_SCHEMA_VERSION'];
  if (typeof schema !== 'number' || !Number.isSafeInteger(schema) || schema < 1) {
    return false;
  }

  return REQUIRED_BOOTSTRAP_FUNCTIONS.every(
    (exportName) => typeof module[exportName] === 'function',
  );
}
