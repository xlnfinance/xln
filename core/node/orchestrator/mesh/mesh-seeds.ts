import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';

const MESH_SEED_DOMAIN = 'xln:mesh-child-seed:v1';

export const requireMeshRootSeed = (env: NodeJS.ProcessEnv = process.env): string => {
  const seed = String(env['XLN_MESH_ROOT_SEED'] || '').trim();
  if (!seed) {
    throw new Error('XLN_MESH_ROOT_SEED_MISSING: provision an operator seed before starting the mesh');
  }
  return seed;
};

export const deriveMeshChildSeed = (rootSeed: string, purpose: string): string => {
  const normalizedPurpose = String(purpose || '').trim().toLowerCase();
  if (!rootSeed) throw new Error('XLN_MESH_ROOT_SEED_MISSING');
  if (!normalizedPurpose) throw new Error('XLN_MESH_CHILD_SEED_PURPOSE_MISSING');
  return createHmac('sha256', rootSeed)
    .update(`${MESH_SEED_DOMAIN}|${normalizedPurpose}`)
    .digest('hex');
};

export const deriveManagedSignerSeed = (runtimeSeed: string, signerLabel: string): string => {
  const normalizedLabel = String(signerLabel || '').trim().toLowerCase();
  if (!normalizedLabel) throw new Error('XLN_MANAGED_SIGNER_LABEL_MISSING');
  return deriveMeshChildSeed(runtimeSeed, `managed-signer:${normalizedLabel}`);
};

export const deriveManagedSignerInventory = (
  runtimeSeed: string,
  signerLabels: readonly string[],
): readonly Readonly<{ seed: string; label: string }>[] => signerLabels.map(label => ({
  label,
  seed: deriveManagedSignerSeed(runtimeSeed, label),
}));

export const crossLoadSignerLabels = (cohortIndex: number): readonly [string, string] => {
  if (!Number.isSafeInteger(cohortIndex) || cohortIndex < 0) {
    throw new Error('PRODUCTION_SWAP_LOAD_COHORT_INDEX_INVALID');
  }
  return [`production-load-source-${cohortIndex}`, `production-load-target-${cohortIndex}`];
};

export const buildCrossLoadStartupSignerLabels = (swaps: number): readonly string[] => {
  // The managed-child inventory admits 256 signers, including Custody's primary owner.
  if (!Number.isSafeInteger(swaps) || swaps < 1 || swaps > 127) {
    throw new Error('PRODUCTION_SWAP_LOAD_COHORT_COUNT_INVALID');
  }
  return Array.from({ length: swaps }, (_, index) => crossLoadSignerLabels(index)).flat();
};

export const readMeshSeedOverrides = (
  raw: string | undefined,
  variableName: string,
): Record<string, string> => {
  const normalized = String(raw || '').trim();
  if (!normalized) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch (error) {
    throw new Error(`${variableName}_INVALID: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${variableName}_INVALID: expected an object`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const seed = typeof value === 'string' ? value.trim() : '';
    if (!seed) throw new Error(`${variableName}_INVALID: ${key} seed is empty`);
    out[key.toUpperCase()] = seed;
  }
  return out;
};

export const resolveMeshRuntimeSeed = (
  rootSeed: string,
  overrides: Readonly<Record<string, string>>,
  runtimeName: string,
): string => overrides[runtimeName.toUpperCase()] || deriveMeshChildSeed(rootSeed, `runtime:${runtimeName}`);

/**
 * Invariant I2: a dedicated Custody seed reaches the orchestrator only as the contents of its file. The managed
 * start names the path; no shell reads the value, so it is in no shell variable, argument, PM2 environment or
 * dump, and no error here quotes it. With a path named, a Custody seed in the environment map stops the start:
 * that map is how stands and tests pass public test seeds, and on a managed host it would be a second source.
 * No file means Custody derives from the mesh root like every other runtime; whether that is the seed the ledger
 * was created with is decided by the ledger's pin (custody-identity.ts), not here.
 */
export const withCustodySeedFile = (
  overrides: Readonly<Record<string, string>>,
  seedFile: string | null,
): Readonly<Record<string, string>> => {
  if (seedFile === null) return overrides;
  if (overrides['CUSTODY']) throw new Error(`CUSTODY_SEED_ENV_FORBIDDEN: the Custody seed is read from ${seedFile}`);
  if (!existsSync(seedFile)) return overrides;
  const stat = statSync(seedFile);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
    throw new Error(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:mode=${(stat.mode & 0o777).toString(8)}`);
  }
  const seed = readFileSync(seedFile, 'utf8').replace(/[\r\n]/g, '');
  if (!/^[0-9a-fA-F]{64}$/.test(seed)) throw new Error(`CUSTODY_SEED_FILE_INVALID:${seedFile}`);
  return { ...overrides, CUSTODY: seed };
};
