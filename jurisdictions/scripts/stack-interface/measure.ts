/**
 * Measurements behind stack-interface.json, all on a local Osaka chain:
 *  - per-function gas: `forge test --gas-report`, which runs every top-level test call as
 *    its own transaction, so the numbers are receipt gas;
 *  - deployment gas: receipts of the deployment module's own CREATE transactions on anvil;
 *  - model points: the isolated StackGasModelTest logs.
 * Nothing here estimates: a failed command or an unexpected test failure aborts.
 */
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';
import { spawnChain } from '../../../core/support/process/owned-chain';

export type FunctionGas = { min: number; median: number; max: number; calls: number };
export type GasReport = { functions: Record<string, Record<string, FunctionGas>>; deployments: Record<string, number> };
type Draft = { contract: string; method?: string; transaction: Record<string, unknown> };
type ForgeTests = Record<string, { test_results: Record<string, { status: string; decoded_logs?: string[] }> }>;

export const FUZZ_SEED = '0x786c6e';
export const MODEL_SUITE = 'StackGasModelTest';
/**
 * These suites add the 21,000 base and calldata gas to their own budgets and run with
 * `isolate = false` (jurisdictions/foundry.toml). Under the isolation a gas report forces,
 * that gas is counted twice and their budget assertions fail; the gas they report is still
 * the true transaction gas, so their calls stay in the statistics.
 */
export const SELF_ACCOUNTING_SUITES = ['BatchBoundsTest', 'DisputeCounterGasTest', 'DisputeGasAdmissionTest'] as const;

const jurisdictions = (root: string): string => join(root, 'jurisdictions');

const run = (root: string, command: string[], allowedExitCodes: readonly number[] = [0]): string => {
  const result = Bun.spawnSync(command, { cwd: jurisdictions(root), stdout: 'pipe', stderr: 'pipe' });
  if (!allowedExitCodes.includes(result.exitCode)) {
    throw new Error(`STACK_MEASURE_COMMAND_FAILED:${command.join(' ')}:exit=${result.exitCode}\n${result.stderr.toString().slice(-4000)}`);
  }
  return result.stdout.toString();
};

const lastJson = <T>(output: string, command: string): T => {
  const line = output.trim().split('\n').reverse().find(candidate => /^[[{]/.test(candidate));
  if (!line) throw new Error(`STACK_MEASURE_JSON_MISSING:${command}`);
  return JSON.parse(line) as T;
};

const forgeTests = (root: string, args: string[], allowedExitCodes: readonly number[]): ForgeTests => {
  // -vv makes forge include decoded console logs in the JSON.
  const command = ['forge', 'test', '--root', '.', '--isolate', '--fuzz-seed', FUZZ_SEED, '--json', '-vv', ...args];
  return lastJson<ForgeTests>(run(root, command, allowedExitCodes), command.join(' '));
};

/** Tests that fail once every call is a transaction; any failure outside the self-accounting suites aborts. */
export const isolatedBudgetFailures = (root: string): string[] => {
  const failures = Object.entries(forgeTests(root, ['--no-match-contract', MODEL_SUITE], [0, 1])).flatMap(([suite, { test_results }]) =>
    Object.entries(test_results).filter(([, result]) => result.status !== 'Success').map(([test]) => `${suite.split(':')[1]}.${test}`));
  const unexpected = failures.filter(name => !SELF_ACCOUNTING_SUITES.some(suite => name.startsWith(`${suite}.`)));
  if (unexpected.length) throw new Error(`STACK_MEASURE_TEST_FAILED:${unexpected.join(',')}`);
  return failures.sort();
};

export const parseGasReport = (report: unknown): GasReport => {
  if (!Array.isArray(report)) throw new Error('STACK_GAS_REPORT_INVALID');
  const functions: GasReport['functions'] = {};
  const deployments: GasReport['deployments'] = {};
  for (const entry of report as { contract: string; deployment: { gas: number }; functions: Record<string, FunctionGas> }[]) {
    const stats = Object.fromEntries(Object.entries(entry.functions).map(([signature, gas]) => {
      const { min, median, max, calls } = gas;
      if (![min, median, max, calls].every(Number.isSafeInteger) || calls <= 0 || min > median || median > max) {
        throw new Error(`STACK_GAS_REPORT_ENTRY_INVALID:${entry.contract}:${signature}`);
      }
      return [signature, { min, median, max, calls }];
    }));
    functions[entry.contract] = stats;
    deployments[entry.contract] = entry.deployment.gas;
  }
  return { functions, deployments };
};

export const gasReport = (root: string): GasReport => {
  const command = [
    'forge', 'test', '--root', '.', '--gas-report', '--fuzz-seed', FUZZ_SEED, '--json', '--no-match-contract', MODEL_SUITE,
  ];
  return parseGasReport(lastJson<unknown>(run(root, command, [0, 1]), command.join(' ')));
};

export const modelLogLines = (root: string): string[] =>
  Object.values(forgeTests(root, ['--match-contract', MODEL_SUITE], [0]))
    .flatMap(({ test_results }) => Object.keys(test_results).sort().flatMap(test => test_results[test]!.decoded_logs ?? []));

const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('STACK_MEASURE_PORT_UNAVAILABLE'))));
  });
});

/** Sends the deployment drafts to a fresh anvil (Osaka) and returns receipt gas per CREATE, keyed `source:Contract`. */
export const deploymentReceiptGas = async (
  prepare: (inputs: { chainId: number; from: string }) => Promise<Draft[]>,
): Promise<Record<string, number>> => {
  const port = await freePort();
  const chainId = 31337;
  const anvil = spawnChain(['--port', String(port), '--hardfork', 'osaka', '--chain-id', String(chainId), '--silent'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const response = await fetch(`http://127.0.0.1:${port}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await response.json() as { result?: T; error?: unknown };
    if (body.error !== undefined) throw new Error(`STACK_MEASURE_RPC_FAILED:${method}:${JSON.stringify(body.error)}`);
    return body.result as T;
  };
  const until = async <T>(what: string, attempt: () => Promise<T | null>): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const value = await attempt();
      if (value !== null) return value;
      await Bun.sleep(50);
    }
    throw new Error(`STACK_MEASURE_TIMEOUT:${what}`);
  };
  try {
    await until('anvil', () => rpc<string>('eth_chainId', []).catch(() => null));
    const [from] = await rpc<string[]>('eth_accounts', []);
    if (!from) throw new Error('STACK_MEASURE_ANVIL_ACCOUNT_MISSING');
    const gas: Record<string, number> = {};
    for (const draft of await prepare({ chainId, from })) {
      const hash = await rpc<string>('eth_sendTransaction', [draft.transaction]);
      const receipt = await until(`receipt:${draft.contract}`, () =>
        rpc<{ gasUsed: string; status: string } | null>('eth_getTransactionReceipt', [hash]));
      if (receipt.status !== '0x1') throw new Error(`STACK_MEASURE_DEPLOYMENT_REVERTED:${draft.contract}`);
      if (!draft.method) gas[draft.contract] = Number(receipt.gasUsed);
    }
    return gas;
  } finally {
    const ended = once(anvil, 'exit');
    anvil.kill();
    await ended;
  }
};

export const toolVersion = (tool: 'forge' | 'anvil'): string => {
  const output = Bun.spawnSync([tool, '--version'], { stdout: 'pipe', stderr: 'pipe' });
  const version = /(\d+\.\d+\.\d+[^\s]*)/.exec(output.stdout.toString())?.[1];
  if (output.exitCode !== 0 || !version) throw new Error(`STACK_MEASURE_TOOL_MISSING:${tool}`);
  return version;
};

const filesUnder = (path: string): string[] =>
  statSync(path).isFile() ? [path] : readdirSync(path).sort().flatMap(name => filesUnder(join(path, name)));

/**
 * One hash over everything a measurement depends on. A committed JSON whose hash no
 * longer matches was measured on other sources and must be regenerated.
 */
export const measurementInputsSha256 = (root: string, paths: readonly string[]): string => {
  const hash = createHash('sha256');
  for (const file of paths.flatMap(path => filesUnder(join(root, path))).sort()) {
    hash.update(`${relative(root, file)}\0${createHash('sha256').update(readFileSync(file)).digest('hex')}\n`);
  }
  return hash.digest('hex');
};
