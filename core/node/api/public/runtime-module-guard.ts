import { isRecord } from '../../../support/boundary-guards';
import type { XLNModule } from './runtime-module';

const EXPECTED_RUNTIME_SCHEMA_VERSION = 1;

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
  'planSwapCommand',
  'planReceiveCapacity',
  'planAccountFunding',
  'readAccountCapacity',
  'findPaymentRoutes',
  'submitCrossJurisdictionIntent',
  'seedBrowserJurisdictionsCache',
] as const satisfies readonly (keyof XLNModule)[];

export function isXLNModuleLoaded(module: unknown): module is XLNModule {
  if (!isRecord(module)) return false;
  if (module['RUNTIME_SCHEMA_VERSION'] !== EXPECTED_RUNTIME_SCHEMA_VERSION) {
    return false;
  }

  return REQUIRED_BOOTSTRAP_FUNCTIONS.every(
    (exportName) => typeof module[exportName] === 'function',
  );
}
