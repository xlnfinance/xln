import { assertTypeScriptAccountExecution } from '../../../runtime/config/account-execution';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { isSingleSignerBoard } from '../../../entity/consensus/replica-validation';
import type { ConsensusConfig } from '../../../entity/types';
import { createStructuredLogger } from '../../../support/logger';
import { assertRustSameProbe } from '../../../qa/hlt/probe';

export type HubEngineKind = 'rust' | 'typescript';

/**
 * The Rust engine hosts single-signer Entities only: its kernel has no
 * multi-validator PROPOSE/PRECOMMIT/COMMIT path (native restore already
 * refuses `SINGLE_SIGNER_REQUIRED`). Refuse loudly where a board is bound to
 * the engine, before any process or genesis file exists.
 */
export const assertRustEngineSingleSignerBoard = (
  board: ConsensusConfig,
  label: string,
): ConsensusConfig => {
  if (isSingleSignerBoard(board)) return board;
  throw new Error(
    `RUST_ENGINE_SINGLE_SIGNER_ONLY:${label}:validators=${String(board.validators.length)}` +
      `:threshold=${String(board.threshold)}`,
  );
};

export const canonicalHubEngine = (
  hubName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): HubEngineKind => {
  const normalized = hubName.trim().toUpperCase();
  if (!/^H[1-9][0-9]*$/.test(normalized)) {
    throw new Error(`HUB_ENGINE_NAME_INVALID:${hubName}`);
  }
  assertTypeScriptAccountExecution(env);
  // Only the local HLT stand (same-J swaps or payments) can run an independent native process.
  // This never selects Rust as the Account executor inside a TS Runtime.
  if (env['XLN_HLT_NATIVE_H1'] === undefined || env['XLN_HLT_NATIVE_H1'] === '0') return 'typescript';
  const mode = env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_MODE'];
  const probe = env['XLN_HLT_BOUNDED_SAME'] === 'probe';
  if (probe) {
    assertRustSameProbe(env, mode ?? '', Number(env['XLN_HLT_USERS']), Number(env['XLN_HLT_RATE_PER_USER']),
      Number(env['XLN_HLT_DURATION_S']));
  }
  const singleHub = (probe || env['XLN_HLT_DURATION_S'] === '20') && env['XLN_HLT_H1_ONLY'] === '1' &&
    env['XLN_HUB_COUNT'] === '1' && normalized === 'H1' &&
    (mode === 'same' || mode === 'payments');
  const fourHopSmoke = env['XLN_HLT_DURATION_S'] === '5' && env['XLN_HLT_USERS'] === '1000' &&
    env['XLN_HLT_RATE_PER_USER'] === '1' && env['XLN_HLT_H1_ONLY'] === '0' &&
    env['XLN_HUB_COUNT'] === '3' && ['H1', 'H2', 'H3'].includes(normalized) &&
    mode === 'same';
  if (env['XLN_HLT_NATIVE_H1'] !== '1' || env['XLN_HLT_ENGINE'] !== 'ts' || !env['XLN_STAND_LOCK_TOKEN'] ||
      !(singleHub || fourHopSmoke) || env['XLN_MM_CROSS_J'] !== '0' ||
      env['XLN_LOCAL_PROD_SMOKE_SWAP_LOAD_SMOKE'] !== '1' ||
      env['XLN_MESH_PRIMARY_JURISDICTION_ONLY'] !== '1') {
    throw new Error('NATIVE_H1_STAND_REQUIRED');
  }
  return normalized === 'H1' ? 'rust' : 'typescript';
};

export type RustHubProcessConfig = Readonly<{
  name: string;
  apiHost: string;
  apiPort: number;
  directHost: string;
  directPort: number;
  dbPath: string;
  routesFile: string;
  genesisFile: string;
  jurisdictionsPath: string;
  runtimeSignerLabel: string;
  entitySignerLabel: string;
  primaryEntityId: string;
  workers: number;
  metricsMs?: number;
  binary?: string;
}> & (
  | Readonly<{ managedStdin: true; runtimeSeedFile?: never; entityKeyFile?: never }>
  | Readonly<{ managedStdin?: false; runtimeSeedFile: string; entityKeyFile: string }>
);

export type RustHubProcessPlan = Readonly<{
  executable: string;
  args: readonly string[];
  nativeDb: string;
}>;

const RSCORE_RUNTIME_BUILD_COMMAND =
  'cargo --config rscore/.cargo/config.toml build --release --locked --manifest-path rscore/Cargo.toml -p xln-rscore-process --bin xlnrs';

const newestRustBuildInputMs = (path: string): number => {
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === 'target' || entry.name === '.git' || entry.name === 'db') continue;
    const entryPath = join(path, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestRustBuildInputMs(entryPath));
      continue;
    }
    if (!entry.isFile() || !/\.(?:rs|toml|lock)$/.test(entry.name)) continue;
    newest = Math.max(newest, statSync(entryPath).mtimeMs);
  }
  return newest;
};

/**
 * Dev must never launch a release binary that predates its Rust inputs. The
 * This function only proves the executable freshness invariant. The canonical
 * dev preflight owns the single bounded release build when this check fails.
 */
export const assertRustHubBinaryFresh = (
  repositoryRoot: string,
  binary = 'rscore/target/release/xlnrs',
): string => {
  const root = resolve(repositoryRoot);
  const executable = resolve(root, binary);
  if (!existsSync(executable)) {
    throw new Error(`RUST_HUB_BINARY_MISSING:${executable}:run=${RSCORE_RUNTIME_BUILD_COMMAND}`);
  }
  const rustRoot = join(root, 'rscore');
  const binaryMs = statSync(executable).mtimeMs;
  const inputMs = newestRustBuildInputMs(rustRoot);
  if (inputMs > binaryMs) {
    throw new Error(`RUST_HUB_BINARY_STALE:${executable}:run=${RSCORE_RUNTIME_BUILD_COMMAND}`);
  }
  return executable;
};

const positivePort = (value: number, field: string): void => {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`RUST_HUB_${field}_INVALID:${String(value)}`);
  }
};

/**
 * Canonical production process plan for H1. Marker arguments (`--name`,
 * `--api-port`, `--db-path`) also bind stale-process discovery to this exact
 * database owner; they are native CLI fields, not a TypeScript sidecar.
 */
export const buildRustHubProcessPlan = (config: RustHubProcessConfig): RustHubProcessPlan => {
  if (config.name.trim().toUpperCase() !== 'H1') {
    throw new Error(`RUST_HUB_ROLE_INVALID:${config.name}`);
  }
  return nativePlan(config, 'H1');
};

// A standalone process owns its own genesis, routes and database. This path
// never selects a new production executor inside the TS mesh.
export const buildRustNodeProcessPlan = (
  config: RustHubProcessConfig & { managedStdin: true },
): RustHubProcessPlan => {
  if (config.managedStdin !== true || config.apiHost !== '127.0.0.1' || config.directHost !== '127.0.0.1') {
    throw new Error('RUST_NODE_LOCAL_MANAGED_REQUIRED');
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(config.name)) throw new Error('RUST_NODE_NAME_INVALID');
  return nativePlan(config, config.name);
};

function nativePlan(config: RustHubProcessConfig, name: string): RustHubProcessPlan {
  positivePort(config.apiPort, 'API_PORT');
  positivePort(config.directPort, 'DIRECT_PORT');
  if (config.apiHost === config.directHost && config.apiPort === config.directPort) {
    throw new Error(`RUST_HUB_LISTENER_COLLISION:${config.apiHost}:${String(config.apiPort)}`);
  }
  if (!Number.isSafeInteger(config.workers) || config.workers < 1) {
    throw new Error(`RUST_HUB_WORKERS_INVALID:${String(config.workers)}`);
  }
  const primaryEntityId = config.primaryEntityId.trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(primaryEntityId)) {
    throw new Error(`RUST_HUB_PRIMARY_ENTITY_ID_INVALID:${config.primaryEntityId}`);
  }
  const binary = resolve(config.binary || 'rscore/target/release/xlnrs');
  if (!existsSync(binary)) throw new Error(`RUST_HUB_BINARY_MISSING:${binary}`);
  const nativeDb = join(resolve(config.dbPath), 'rscore-native');
  return {
    executable: binary,
    nativeDb,
    args: [
      'live',
      '--name', name,
      '--api-bind', `${config.apiHost}:${String(config.apiPort)}`,
      '--api-port', String(config.apiPort),
      '--db-path', resolve(config.dbPath),
      '--native-db', nativeDb,
      ...(config.managedStdin ? ['--managed-stdin'] : [
        '--runtime-seed-file', resolve(config.runtimeSeedFile),
        '--entity-encryption-private-key-file', resolve(config.entityKeyFile),
      ]),
      '--runtime-signer-label', config.runtimeSignerLabel,
      '--entity-signer-label', config.entitySignerLabel,
      '--primary-entity-id', primaryEntityId,
      '--bind', `${config.directHost}:${String(config.directPort)}`,
      '--routes', resolve(config.routesFile),
      '--genesis-config', resolve(config.genesisFile),
      '--jurisdictions', resolve(config.jurisdictionsPath),
      '--workers', String(config.workers),
      '--metrics-ms', String(config.metricsMs ?? 1_000),
    ],
  };
}

export type RustHubStatus = Readonly<{
  status: 'ready' | 'metrics';
  runtimeId?: string;
  height: number;
  listen?: string;
}>;

const rustHubStatusLog = createStructuredLogger('orchestrator.rust_hub_status');

// The line arrives in the child's stdout listener: a throw there would be an
// uncaught exception that stops every hub. Reject it loudly instead; a hub
// that never reports a valid ready line fails its self-ready deadline.
const rejectRustHubStatus = (code: string, line: string): null => {
  rustHubStatusLog.error('status.rejected', { code, line: line.slice(0, 512) });
  return null;
};

export const parseRustHubStatus = (line: string): RustHubStatus | null => {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['status'] !== 'ready' && row['status'] !== 'metrics') return null;
  if (!Number.isSafeInteger(row['height']) || Number(row['height']) < 0) {
    return rejectRustHubStatus('RUST_HUB_STATUS_HEIGHT_INVALID', trimmed);
  }
  if (row['status'] === 'ready') {
    const runtimeId = String(row['runtimeId'] || '').toLowerCase();
    const listen = String(row['listen'] || '');
    if (!/^0x[0-9a-f]{40}$/.test(runtimeId) || !listen) {
      return rejectRustHubStatus('RUST_HUB_READY_IDENTITY_INVALID', trimmed);
    }
    return { status: 'ready', runtimeId, height: Number(row['height']), listen };
  }
  return { status: 'metrics', height: Number(row['height']) };
};
