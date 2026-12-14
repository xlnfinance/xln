import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { errorMessage } from '../../../support/boundary-guards';
import { createStructuredLogger } from '../../../support/logger';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import { safeStringify } from '../../../protocol/serialization';
import type { ManagedRuntimeLease, ManagedRuntimeSpec } from '../orchestrator-types';

export type ManagedProcessTableEntry = { pid: number; processStartedAt: number; command: string };

export type ManagedProcessOps = {
  kill(pid: number, signal: NodeJS.Signals | 0): true;
  sleep(ms: number): Promise<void>;
};

type ManagedRuntimeLeaseManagerConfig = {
  controlPlaneDir: string;
  ownerId: string;
  processOps?: ManagedProcessOps;
};

const managedLeaseLog = createStructuredLogger('orchestrator.managed_leases');

const decodeManagedRuntimeLease = (value: unknown): ManagedRuntimeLease => {
  const lease = requireBoundaryRecord(value, 'MANAGED_RUNTIME_LEASE_INVALID');
  requireExactBoundaryKeys(
    lease,
    ['role', 'name', 'script', 'apiPort', 'dbPath', 'ownerId', 'orchestratorPid', 'pid', 'cwd', 'startedAt', 'processStartedAt', 'updatedAt'],
    [],
    'MANAGED_RUNTIME_LEASE_FIELDS_INVALID',
  );
  if ((lease['role'] !== 'hub' && lease['role'] !== 'market-maker') ||
      (lease['script'] !== 'core/node/orchestrator/hub-node.ts' &&
        lease['script'] !== 'core/node/orchestrator/mm-node.ts' &&
        lease['script'] !== 'rscore/target/release/xlnrs') ||
      typeof lease['name'] !== 'string' || !lease['name'] ||
      typeof lease['dbPath'] !== 'string' || !lease['dbPath'] ||
      typeof lease['ownerId'] !== 'string' || !lease['ownerId'] ||
      typeof lease['cwd'] !== 'string' || !lease['cwd']) {
    throw new Error('MANAGED_RUNTIME_LEASE_IDENTITY_INVALID');
  }
  return {
    role: lease['role'],
    name: lease['name'],
    script: lease['script'],
    apiPort: requireBoundaryInteger(lease['apiPort'], 'MANAGED_RUNTIME_LEASE_API_PORT_INVALID', 1),
    dbPath: lease['dbPath'],
    ownerId: lease['ownerId'],
    orchestratorPid: requireBoundaryInteger(lease['orchestratorPid'], 'MANAGED_RUNTIME_LEASE_ORCHESTRATOR_PID_INVALID', 1),
    pid: requireBoundaryInteger(lease['pid'], 'MANAGED_RUNTIME_LEASE_PID_INVALID', 1),
    cwd: lease['cwd'],
    startedAt: requireBoundaryInteger(lease['startedAt'], 'MANAGED_RUNTIME_LEASE_STARTED_AT_INVALID'),
    processStartedAt: requireBoundaryInteger(lease['processStartedAt'], 'MANAGED_RUNTIME_LEASE_PROCESS_STARTED_AT_INVALID', 1),
    updatedAt: requireBoundaryInteger(lease['updatedAt'], 'MANAGED_RUNTIME_LEASE_UPDATED_AT_INVALID'),
  };
};

const defaultProcessOps: ManagedProcessOps = {
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: ms => scheduler.wait(ms),
};

const isPidAlive = (pid: number, ops: ManagedProcessOps = defaultProcessOps): boolean => {
  try {
    ops.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw new Error(`MANAGED_RUNTIME_PID_PROBE_FAILED:pid=${pid}:error=${errorMessage(error)}`, {
      cause: error,
    });
  }
};

const commandMatchesManagedRuntime = (command: string, spec: ManagedRuntimeSpec): boolean => {
  if (!command.includes(spec.script)) return false;
  if (!command.includes(`--name ${spec.name}`) && !command.includes(`--name=${spec.name}`)) return false;
  const hasApiPort =
    command.includes(`--api-port ${spec.apiPort}`) ||
    command.includes(`--api-port=${spec.apiPort}`);
  const hasDbPath =
    command.includes(`--db-path ${spec.dbPath}`) ||
    command.includes(`--db-path=${spec.dbPath}`);
  return hasApiPort && hasDbPath;
};

export const parseManagedProcessTable = (stdout: string): ManagedProcessTableEntry[] => stdout
  .split(/\r?\n/)
  .map((line): ManagedProcessTableEntry | null => {
    if (!line.trim()) return null;
    const match = line.match(/^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
    if (!match) throw new Error(`MANAGED_PROCESS_TABLE_ROW_INVALID:${line.trim()}`);
    const [, pidText, startedText, commandText] = match;
    if (!pidText || !startedText || commandText === undefined) {
      throw new Error(`MANAGED_PROCESS_TABLE_ROW_INVALID:${line.trim()}`);
    }
    const pid = Number.parseInt(pidText, 10);
    if (!Number.isFinite(pid) || pid <= 0) throw new Error(`MANAGED_PROCESS_TABLE_PID_INVALID:${pidText}`);
    if (pid === process.pid) return null;
    const processStartedAt = Date.parse(startedText);
    if (!Number.isFinite(processStartedAt) || processStartedAt <= 0) {
      throw new Error(`MANAGED_PROCESS_TABLE_START_INVALID:pid=${pid}:value=${startedText}`);
    }
    return { pid, processStartedAt, command: commandText.trim() };
  })
  .filter((row): row is ManagedProcessTableEntry => row !== null);

export const managedLeaseMatchesProcessBirth = (
  lease: Pick<ManagedRuntimeLease, 'pid' | 'processStartedAt'>,
  processEntry: Pick<ManagedProcessTableEntry, 'pid' | 'processStartedAt'>,
): boolean => lease.pid === processEntry.pid && lease.processStartedAt === processEntry.processStartedAt;

export const killManagedProcessIds = async (
  pids: number[],
  label: string,
  ops: ManagedProcessOps = defaultProcessOps,
): Promise<void> => {
  if (pids.length === 0) return;
  managedLeaseLog.warn('stale_processes.kill', { label, pids });
  for (const pid of pids) {
    try {
      ops.kill(pid, 'SIGTERM');
    } catch (error) {
      managedLeaseLog.warn('stale_process.sigterm_failed', { label, pid, error: errorMessage(error) });
    }
  }
  await ops.sleep(1_000);
  for (const pid of pids) {
    if (!isPidAlive(pid, ops)) continue;
    try {
      ops.kill(pid, 'SIGKILL');
    } catch (error) {
      managedLeaseLog.warn('stale_process.sigkill_failed', { label, pid, error: errorMessage(error) });
    }
  }
  await ops.sleep(200);
  const survivors = pids.filter(pid => isPidAlive(pid, ops));
  if (survivors.length > 0) {
    managedLeaseLog.error('stale_processes.survived_sigkill', { label, pids: survivors });
    throw new Error(`MANAGED_RUNTIME_PROCESS_TERMINATION_FAILED:${label}:pids=${survivors.join(',')}`);
  }
};

export const readManagedProcessTable = async (
  spawnProcess: typeof spawn = spawn,
): Promise<ManagedProcessTableEntry[]> => {
  return await new Promise<ManagedProcessTableEntry[]>((resolve, reject) => {
    const child = spawnProcess('ps', ['-axo', 'pid=,lstart=,command='], {
      cwd: process.cwd(),
      // lstart follows the user's locale ("Tue  6 Oct" in en_GB); the parser expects the C format.
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!child.stdout || !child.stderr) {
      reject(new Error('MANAGED_PROCESS_TABLE_PIPE_UNAVAILABLE'));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString();
    });

    child.on('error', error => {
      if (settled) return;
      settled = true;
      reject(new Error(`MANAGED_PROCESS_TABLE_SPAWN_FAILED:${errorMessage(error)}`, { cause: error }));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(
          `MANAGED_PROCESS_TABLE_EXIT_FAILED:code=${String(code)}:signal=${String(signal || '')}:` +
          `stderr=${stderr.trim() || 'empty'}`,
        ));
        return;
      }
      try {
        resolve(parseManagedProcessTable(stdout));
      } catch (error) {
        reject(error);
      }
    });
  });
};

export const createManagedRuntimeLeaseManager = (config: ManagedRuntimeLeaseManagerConfig) => {
  const processOps = config.processOps ?? defaultProcessOps;
  const leasePathFor = (spec: ManagedRuntimeSpec): string =>
    join(config.controlPlaneDir, `${spec.role}-${spec.name.toLowerCase()}.lease.json`);

  const readLease = (spec: ManagedRuntimeSpec): ManagedRuntimeLease | null => {
    const path = leasePathFor(spec);
    if (!existsSync(path)) return null;
    try {
      const parsed = decodeManagedRuntimeLease(JSON.parse(readFileSync(path, 'utf8')));
      if (
        parsed.role === spec.role &&
        parsed.name === spec.name &&
        parsed.script === spec.script &&
        Number(parsed.apiPort) === spec.apiPort &&
        String(parsed.dbPath || '') === spec.dbPath &&
        typeof parsed.ownerId === 'string' &&
        Number.isFinite(parsed.pid) &&
        Number.isFinite(parsed.processStartedAt) &&
        Number(parsed.processStartedAt) > 0
      ) {
        return {
          role: spec.role,
          name: spec.name,
          script: spec.script,
          apiPort: spec.apiPort,
          dbPath: spec.dbPath,
          ownerId: parsed.ownerId,
          orchestratorPid: Number(parsed.orchestratorPid || 0),
          pid: Number(parsed.pid),
          cwd: String(parsed.cwd || ''),
          startedAt: Number(parsed.startedAt || 0),
          processStartedAt: Number(parsed.processStartedAt),
          updatedAt: Number(parsed.updatedAt || 0),
        };
      }
      return null;
    } catch (error) {
      throw new Error(`MANAGED_RUNTIME_LEASE_INVALID:path=${path}:error=${errorMessage(error)}`, { cause: error });
    }
  };

  const writeLease = async (spec: ManagedRuntimeSpec, pid: number, startedAt: number): Promise<void> => {
    const row = (await readManagedProcessTable()).find(candidate => candidate.pid === pid);
    if (!row) throw new Error(`MANAGED_RUNTIME_PROCESS_BIRTH_MISSING:pid=${pid}`);
    mkdirSync(config.controlPlaneDir, { recursive: true });
    const lease: ManagedRuntimeLease = {
      ...spec,
      ownerId: config.ownerId,
      orchestratorPid: process.pid,
      pid,
      cwd: process.cwd(),
      startedAt,
      processStartedAt: row.processStartedAt,
      updatedAt: Date.now(),
    };
    const path = leasePathFor(spec);
    const tmpPath = `${path}.tmp`;
    writeFileSync(tmpPath, `${safeStringify(lease)}\n`);
    renameSync(tmpPath, path);
  };

  const removeLease = (spec: ManagedRuntimeSpec, pid?: number | null): void => {
    const lease = readLease(spec);
    if (!lease) return;
    if (lease.ownerId !== config.ownerId) return;
    if (pid !== undefined && pid !== null && lease.pid !== pid) return;
    rmSync(leasePathFor(spec), { force: true });
  };

  const reapStale = async (
    spec: ManagedRuntimeSpec,
    currentPid: number,
    processTable?: ManagedProcessTableEntry[],
  ): Promise<void> => {
    const table = processTable ?? await readManagedProcessTable();
    const candidates = new Set<number>();
    const reusedPids = new Set<number>();
    // PID plus OS birth time identify the exact process this lease recorded.
    // Its command line need not contain spec.script: XLN_RSCORE_BINARY may
    // launch the native H1 from any path.
    const birthVerifiedPids = new Set<number>();
    const lease = readLease(spec);
    if (lease) {
      if (!isPidAlive(lease.pid, processOps)) {
        rmSync(leasePathFor(spec), { force: true });
      } else {
        const row = table.find(candidate => candidate.pid === lease.pid);
        if (!row) throw new Error(`MANAGED_RUNTIME_LIVE_PID_MISSING_FROM_TABLE:pid=${lease.pid}`);
        if (!managedLeaseMatchesProcessBirth(lease, row)) {
          reusedPids.add(lease.pid);
          rmSync(leasePathFor(spec), { force: true });
          managedLeaseLog.warn('lease.pid_reused', {
            pid: lease.pid,
            leasedProcessStartedAt: lease.processStartedAt,
            actualProcessStartedAt: row.processStartedAt,
          });
        } else if (lease.ownerId !== config.ownerId && lease.pid !== currentPid) {
          candidates.add(lease.pid);
          birthVerifiedPids.add(lease.pid);
        }
      }
    }

    const commandByPid = new Map<number, string>();
    for (const row of table) {
      commandByPid.set(row.pid, row.command);
      if (row.pid === currentPid || reusedPids.has(row.pid)) continue;
      if (commandMatchesManagedRuntime(row.command, spec)) candidates.add(row.pid);
    }

    const verified: number[] = [];
    for (const pid of candidates) {
      if (pid === process.pid || pid === currentPid || !isPidAlive(pid, processOps)) continue;
      const command = commandByPid.get(pid) || '';
      if (birthVerifiedPids.has(pid) || commandMatchesManagedRuntime(command, spec)) {
        verified.push(pid);
      }
    }

    await killManagedProcessIds(verified, `${spec.name} ${spec.role} process(es)`, processOps);
  };

  return {
    leasePathFor,
    readLease,
    writeLease,
    removeLease,
    reapStale,
  };
};
