import { expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { quiesceChildren } from '../../../node/orchestrator/process/quiesce-children';

test('a child that exits while it is asked to quiesce plans no new start', async () => {
  const wanted = new Set<number>();
  const restarts: number[] = [];
  const start = async (): Promise<ChildProcess> => {
    const proc = spawn('sleep', ['30'], { stdio: 'ignore' });
    await once(proc, 'spawn');
    // As the spawners of the Hubs and the market maker decide it.
    proc.once('exit', () => { if (!wanted.delete(proc.pid!)) restarts.push(proc.pid!); });
    return proc;
  };
  const procs = [await start(), await start()];
  const gone = await start();
  gone.kill('SIGKILL');
  await once(gone, 'exit');
  restarts.length = 0;
  const asked: string[] = [];
  const servers = [...procs, gone].map(proc => Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      asked.push(new URL(request.url).pathname);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await once(proc, 'exit');
      }
      return new Response('{}');
    },
  }));
  try {
    await quiesceChildren({
      children: [...procs, gone].map((proc, index) => ({ proc, apiPort: servers[index]!.port! })),
      host: '127.0.0.1', rounds: 1, timeoutMs: 5_000, pauseMs: 1,
      rememberControlledStop: proc => { if (proc?.pid) wanted.add(proc.pid); },
      log: (event, details) => { throw new Error(`${event}:${String(details['error'])}`); },
    });
    expect(asked).toEqual(['/api/control/core/quiesce', '/api/control/core/quiesce']);
    expect(restarts).toEqual([]);
    // Every remembered exit was used up, so no later process with the same pid is taken for a wanted stop.
    expect(wanted.size).toBe(0);
  } finally {
    for (const proc of procs) proc.kill('SIGKILL');
    await Promise.all(servers.map(server => server.stop(true)));
  }
});
