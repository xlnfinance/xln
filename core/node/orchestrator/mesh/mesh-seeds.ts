import { createHmac } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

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

const openSeedFile = (seedFile: string): number | null => {
  try {
    // O_NOFOLLOW: the name itself must be the file. A link could be pointed at another file after any check.
    // O_NONBLOCK: a named pipe with no writer opens at once and is then refused as not a file; without the flag
    // the open would wait for a writer forever.
    return openSync(seedFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new Error(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:symlink`);
    throw error;
  }
};

/**
 * A seed file is opened once and that one descriptor is checked and read: a regular file, owned by this user, mode
 * exactly 600, 64 hex digits. Counterexample: the name is checked as a 600 file, is swapped, and another file is
 * read. Null when there is no such file. No error quotes what the file holds.
 */
export const readSeedFile = (seedFile: string): string | null => {
  const descriptor = openSeedFile(seedFile);
  if (descriptor === null) return null;
  try {
    const stat = fstatSync(descriptor);
    const unsafe = !stat.isFile() ? 'not-a-file'
      : stat.uid !== process.getuid?.() ? `owner=${stat.uid}`
      : (stat.mode & 0o7777) !== 0o600 ? `mode=${(stat.mode & 0o7777).toString(8)}`
      : null;
    if (unsafe) throw new Error(`CUSTODY_SEED_FILE_UNSAFE:${seedFile}:${unsafe}`);
    const seed = readFileSync(descriptor, 'utf8').replace(/[\r\n]/g, '');
    if (!/^[0-9a-fA-F]{64}$/.test(seed)) throw new Error(`CUSTODY_SEED_FILE_INVALID:${seedFile}`);
    return seed;
  } finally {
    closeSync(descriptor);
  }
};

/**
 * Invariant I2: a dedicated Custody seed reaches the orchestrator only as the contents of its file. The managed
 * start names the path; no shell reads the value, so it is in no shell variable, argument, PM2 environment or
 * dump, and no error here quotes it. A Custody seed in the environment map is taken only by a start that
 * declares itself a test stand (XLN_EPHEMERAL_TESTNET=1, set by the e2e runner, whose chains and stores are
 * thrown away) and names no file. The rule does not read NODE_ENV. Counterexample: a manual start with NODE_ENV
 * unset, no flag and a Custody entry left in the environment would create a real ledger under that entry.
 * No file means Custody derives from the mesh root like every other runtime; whether that is the seed the ledger
 * was created with is decided by the ledger's pin (custody/identity/claim.ts), not here.
 */
export const withCustodySeedFile = (
  overrides: Readonly<Record<string, string>>,
  seedFile: string | null,
  testStand: boolean,
): Readonly<Record<string, string>> => {
  if (overrides['CUSTODY'] && (seedFile !== null || !testStand)) {
    throw new Error(`CUSTODY_SEED_ENV_FORBIDDEN: ${seedFile === null
      ? 'only a test stand (XLN_EPHEMERAL_TESTNET=1) takes a Custody seed from the environment'
      : `the Custody seed is read from ${seedFile}`}`);
  }
  const seed = seedFile === null ? null : readSeedFile(seedFile);
  return seed === null ? overrides : { ...overrides, CUSTODY: seed };
};
