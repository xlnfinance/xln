#!/usr/bin/env bun

/**
 * A test environment names the machines one person may use for gates, E2E and load: their own.
 *
 * With no `XLN_TEST_ENV` the environment is this machine alone and nothing here opens a
 * connection, so a contributor's run never reaches somebody else's server or Mac by default.
 * A named environment is `ops/test-envs/<name>.json`; each machine is an SSH alias resolved by
 * the caller's own SSH config and keys, which is where access is actually decided. Addresses
 * and credentials never live in this repository. `homakov.json` is the owner's environment and
 * the reference to copy.
 */

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const TEST_ENV_NAME_ENV = 'XLN_TEST_ENV';
export const TEST_ENV_MACHINE_ENV = 'XLN_TEST_MACHINE';
export const TEST_ENV_DIR = resolve(import.meta.dir, '..', '..', 'ops', 'test-envs');

export type TestMachine = Readonly<{ name: string; ssh: string | null; use: string }>;
export type TestEnv = Readonly<{ name: string; machines: readonly TestMachine[] }>;

export const LOCAL_TEST_ENV: TestEnv = Object.freeze({
  name: 'local',
  machines: Object.freeze([Object.freeze({ name: 'this machine', ssh: null, use: 'everything' })]),
});

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
// An alias reaches `ssh` as one argument: no leading dash, no whitespace, nothing a shell reads.
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9.-]*)?$/;

const requireText = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) throw new Error(code);
  return value;
};

export const parseTestEnv = (name: string, json: string): TestEnv => {
  const raw = JSON.parse(json) as { name?: unknown; machines?: unknown };
  if (raw.name !== name) throw new Error(`TEST_ENV_NAME_MISMATCH:${name}`);
  if (!Array.isArray(raw.machines) || raw.machines.length === 0) throw new Error(`TEST_ENV_MACHINES_REQUIRED:${name}`);
  const machines = raw.machines.map((entry: { name?: unknown; ssh?: unknown; use?: unknown }): TestMachine => {
    const machine = requireText(entry?.name, `TEST_ENV_MACHINE_NAME_INVALID:${name}`);
    if (!NAME.test(machine)) throw new Error(`TEST_ENV_MACHINE_NAME_INVALID:${machine}`);
    const ssh = requireText(entry.ssh, `TEST_ENV_SSH_ALIAS_INVALID:${machine}`);
    if (!SSH_ALIAS.test(ssh)) throw new Error(`TEST_ENV_SSH_ALIAS_INVALID:${machine}`);
    return Object.freeze({ name: machine, ssh, use: requireText(entry.use, `TEST_ENV_MACHINE_USE_REQUIRED:${machine}`) });
  });
  if (new Set(machines.map(machine => machine.name)).size !== machines.length) {
    throw new Error(`TEST_ENV_MACHINE_NAME_DUPLICATE:${name}`);
  }
  return Object.freeze({ name, machines: Object.freeze(machines) });
};

/**
 * The environment of this process. `XLN_TEST_MACHINE` names the machine the process runs on, so
 * it is used in place and not through SSH.
 */
export const resolveTestEnv = (env: NodeJS.ProcessEnv = process.env, dir: string = TEST_ENV_DIR): TestEnv => {
  const name = env[TEST_ENV_NAME_ENV];
  if (name === undefined || name === '' || name === LOCAL_TEST_ENV.name) return LOCAL_TEST_ENV;
  if (!NAME.test(name)) throw new Error(`TEST_ENV_NAME_INVALID:${name}`);
  let json: string;
  try {
    json = readFileSync(join(dir, `${name}.json`), 'utf8');
  } catch {
    throw new Error(`TEST_ENV_UNKNOWN:${name}`);
  }
  const parsed = parseTestEnv(name, json);
  const here = env[TEST_ENV_MACHINE_ENV];
  if (here === undefined || here === '') return parsed;
  if (!parsed.machines.some(machine => machine.name === here)) throw new Error(`TEST_ENV_MACHINE_UNKNOWN:${here}`);
  return Object.freeze({
    name,
    machines: Object.freeze(parsed.machines.map(machine => (machine.name === here ? { ...machine, ssh: null } : machine))),
  });
};

const PROBE = 'uname -sm && getconf _NPROCESSORS_ONLN && uptime';
const PROBE_TIMEOUT_MS = 8_000;

const probe = (machine: TestMachine): Promise<string> =>
  new Promise(resolveLine => {
    const [command, args] = machine.ssh === null
      ? ['sh', ['-c', PROBE]] as const
      : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', machine.ssh, PROBE]] as const;
    const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.on('error', () => resolveLine('unreachable'));
    child.on('exit', code => {
      const [system, cores, uptime] = output.trim().split('\n');
      const load = uptime?.match(/load averages?: ([0-9.,]+)/)?.[1]?.replace(',', '');
      resolveLine(code === 0 && system && cores ? `${system}, ${cores} cores, load ${load ?? '?'}` : 'unreachable');
    });
  });

if (import.meta.main) {
  const testEnv = resolveTestEnv();
  const lines = await Promise.all(testEnv.machines.map(async machine =>
    `${machine.name.padEnd(13)} ${(machine.ssh ?? 'here').padEnd(18)} ${(await probe(machine)).padEnd(34)} ${machine.use}`));
  console.log(`test environment: ${testEnv.name}`);
  for (const line of lines) console.log(line);
}
