import { deriveSignerAddressSync } from '../../account/crypto';
import { dbRootPath } from '../../runtime/replica/platform';
import type { RuntimeReplica } from '../../runtime/types';
import { nodeProcess } from '../../support/process/runtime-process';

import { normalizeDbNamespace } from '../../runtime/replica/db-namespace';

const DEFAULT_DB_NAMESPACE = 'default';

type RuntimeDbKind = 'core' | 'infra';

export { normalizeDbNamespace };

export const deriveRuntimeIdFromSeed = (seed: string): string => deriveSignerAddressSync(seed, '1').toLowerCase();

export const resolveDbNamespace = (
  options: { env?: RuntimeReplica | null; runtimeId?: string | null; runtimeSeed?: string | null } = {},
): string => {
  const explicit = options.env?.dbNamespace;
  if (explicit) return normalizeDbNamespace(explicit);
  const runtimeId = options.runtimeId ?? options.env?.runtimeId;
  if (runtimeId) return normalizeDbNamespace(runtimeId);
  const seed = options.runtimeSeed ?? options.env?.runtimeSeed;
  // A seed that cannot be derived must stop here: the default namespace is
  // shared, so falling back to it would open another Runtime's store.
  return seed ? deriveRuntimeIdFromSeed(seed) : DEFAULT_DB_NAMESPACE;
};

export const resolveDbPath = (env: RuntimeReplica, kind: RuntimeDbKind = 'core'): string => {
  const namespace = resolveDbNamespace({ env });
  const suffix = kind === 'core' ? '' : '-infra';
  return nodeProcess
    ? `${dbRootPath}/${namespace}${suffix}`
    : `${dbRootPath}-${namespace}${suffix}`;
};
