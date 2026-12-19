import { strict as assert } from 'node:assert';
import { join, resolve } from 'node:path';
import { validateJurisdictionsDataValue } from '../../core/jurisdiction/adapter/kernel/jurisdiction-loader';
import type { ProbeConfig } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/worker';

const repo = resolve(import.meta.dir, '../..');
export const origin = 'http://localhost:8080';
const host = '127.0.0.1';
type DualStack = {
  catalogPath: string;
  targetRpc: string;
  relayUrl: string;
  operatorEnv: Record<string, string>;
};

type WatcherCatchup = {
  chainId: number;
  targetBlock: number;
  committedCursor: number;
  authenticatedThrough: number;
};

type RecoveryLog = { ts: string } & (
  | { message: 'recovery.replay_complete'; runtimeId: string; replayDurationMs: number; height: number; checkpointHeight: number; replayedFrameCount: number }
  | ({ message: 'watcher.startup_chain_complete'; depositoryAddress: string; elapsedMs: number; entityFinalizedThrough: number | null } & WatcherCatchup)
  | { message: 'watcher.startup_progress'; complete: boolean; chains: WatcherCatchup[] }
  | { message: 'ready' }
);

export function readDualLogs() {
  let pending = '';
  const commits: number[] = [];
  const startup: RecoveryLog[] = [];
  return {
    commits,
    startup,
    append(chunk: string) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('{') || !line.includes('"scope":') || !line.includes('"message":')) continue;
        const event = JSON.parse(line);
        if (event.scope === 'runtime' && event.message === 'storage.save.done') commits.push(event.height);
        if (
          (event.scope === 'runtime' && event.message === 'recovery.replay_complete') ||
          (event.scope === 'jadapter.rpc' && /^watcher\.startup_(chain_complete|progress)$/.test(event.message)) ||
          (event.scope === 'server' && event.message === 'ready')
        ) startup.push(event);
      }
    },
  };
}

export function isolatedEnv(directory: string) {
  return {
    PATH: process.env['PATH'],
    TMPDIR: process.env['TMPDIR'],
    XLN_DB_PATH: join(directory, 'db'),
    XLN_RDB_ROOT: directory,
  };
}

export function spawnBun(args: string[], env: Record<string, string | undefined>) {
  return Bun.spawn([process.execPath, '--no-env-file', ...args], { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
}

async function spawnHosted(
  directory: string,
  staticDir: string,
  config: ProbeConfig,
  seed: string,
  rpc: string,
  traceCommits: boolean,
  dual?: DualStack,
) {
  const { name, chainId, contracts, blockTimeMs, entityProviderDeploymentBlock } = config.jurisdiction;
  const catalog = join(directory, 'hosted-jurisdictions.json');
  const data = dual
    ? await Bun.file(dual.catalogPath).json().then(value => ({
        ...value,
        jurisdictions: {
          rpc: { ...value.jurisdictions.rpc, rpc },
          rpc2: { ...value.jurisdictions.rpc2, rpc: '/rpc2' },
        },
      }))
    : {
        version: '1',
        lastUpdated: new Date().toISOString(),
        defaults: { timeout: 30_000, retryAttempts: 3, gasLimit: 1_000_000 },
        jurisdictions: {
          [name]: {
            name,
            chainId,
            blockTimeMs,
            entityProviderDeploymentBlock,
            contracts,
            rpc,
            currency: 'ETH',
            explorer: '',
            primary: true,
            status: 'active',
          },
        },
      };
  await Bun.write(catalog, JSON.stringify(validateJurisdictionsDataValue(data)));
  // This process receives only Runtime identity credentials. The MetaMask
  // wallet key is confined to the fixture and the baseline writer.
  return spawnBun(['core/api/server/index.ts', '--host', host, '--port', '8080', '--static-dir', resolve(staticDir)], {
    ...isolatedEnv(directory),
    XLN_RUNTIME_SEED: seed,
    XLN_SKIP_SERVER_BOOTSTRAP: '1',
    XLN_EXIT_ON_SIGTERM: '1',
    XLN_JURISDICTIONS_PATH: catalog,
    XLN_USE_PREDEPLOYED_ADDRESSES: 'true',
    XLN_PREDEPLOYED_JURISDICTION_KEY: dual ? 'rpc' : name,
    USE_ANVIL: 'true',
    ANVIL_RPC: rpc,
    XLN_HOSTED_WALLET_ORIGIN: origin,
    XLN_HOSTED_WALLET_EOA: config.signer,
    XLN_HOSTED_WALLET_RUN_ID: config.hostedRunId,
    ...(dual && { ANVIL_RPC2: dual.targetRpc, INTERNAL_RELAY_URL: dual.relayUrl, XLN_LOG_FORMAT: 'json', ...dual.operatorEnv }),
    ...(traceCommits && { RUNTIME_VERBOSE_LOGS: '1', XLN_LOG_LEVEL: 'debug', ...(!dual && { XLN_LOG_SCOPES: 'runtime' }) }),
  });
}

export async function waitForHosted(child: Pick<Bun.Subprocess, 'exitCode'>, chainId: number) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Hosted Runtime exited during startup');
    const response = await fetch(`${origin}/api/hosted-wallet/challenge`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ chainId }),
      signal: AbortSignal.timeout(1000),
    }).catch(error => {
      if (error instanceof TypeError) return null;
      throw error;
    });
    if (response?.ok) return;
    if (response) assert.equal(response.status, 503, await response.text());
    await Bun.sleep(50);
  }
  throw new Error('Hosted wallet API did not become available');
}

export async function launchHosted(
  directory: string,
  staticDir: string,
  config: ProbeConfig,
  seed: string,
  rpc: string,
  traceCommits: boolean,
  dual?: DualStack,
) {
  const child = await spawnHosted(directory, staticDir, config, seed, rpc, traceCommits, dual);
  const dualLogs = dual && readDualLogs();
  let output = '';
  const stdout = (async () => {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      output += chunk;
      dualLogs?.append(chunk);
    }
    return output;
  })();
  const diagnostics = Promise.all([stdout, new Response(child.stderr).text()]);
  return {
    pid: child.pid,
    commitHeights: () => dualLogs?.commits.slice() ??
      Array.from(output.matchAll(/\[DEBUG\]\[runtime\] storage\.save\.done \{"height":(\d+)\}/g), match =>
        Number(match[1]),
      ),
    recoveryLogs: () => dualLogs?.startup.slice() ?? [],
    waitUntilReady: async () => {
      try {
        await waitForHosted(child, config.jurisdiction.chainId);
      } catch (error) {
        throw new Error(`${error}\n${output}`, { cause: error });
      }
    },
    stop: async (crash = false) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(crash ? 'SIGKILL' : 'SIGTERM');
      const code = await child.exited;
      const logs = (await diagnostics).join('\n');
      if (dual) await Bun.write(join(directory, 'hosted.log'), logs);
      if (crash && child.signalCode === 'SIGKILL') return;
      assert.equal(code, 0, logs);
    },
  };
}
