import {
  spawn, type ChildProcess, type ChildProcessByStdio, type ChildProcessWithoutNullStreams, type SpawnOptions,
  type SpawnOptionsWithoutStdio, type SpawnOptionsWithStdioTuple,
} from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

/**
 * A line on its input says that the process has ended by itself. The end of the input without a line: the parent is gone.
 * `-s KILL`, not `-9`: dash, the /bin/sh of Debian and Ubuntu, takes `--` after `-9` for a process id and kills nothing.
 */
const GUARD = 'read -r ended || kill -s KILL -- "$1" 2>/dev/null; [ -z "$2" ] || rm -rf -- "$2"';

/**
 * Ends `child` when this process ends, however it ends. After SIGKILL no handler of ours runs, but the system closes
 * the pipe to a small guard, and the guard does the rest. `folder` is removed after the child in either case.
 */
export const endWithParent = (child: ChildProcess | { pid: number; exited: Promise<number> }, { group = false, folder = '' } = {}): void => {
  if (!child.pid) return;
  // A session of its own: a signal to the group of the run must not take the guard before its work.
  const guard = spawn('/bin/sh', ['-c', GUARD, 'end-with-parent', `${group ? '-' : ''}${child.pid}`, folder], {
    cwd: '/', detached: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  guard.unref();
  const release = (): void => { guard.stdin.end('ended\n'); };
  if ('exited' in child) void child.exited.then(release);
  else child.once('exit', release);
};

/**
 * The one way to start a local chain in a test or a stand. Without a folder of its own Anvil writes every old state to
 * ~/.foundry/anvil/tmp and leaves it there when it is killed: gigabytes in an hour. TMPDIR alone does not move them.
 */
export function spawnChain(args: readonly string[], options?: SpawnOptionsWithoutStdio, bin?: string): ChildProcessWithoutNullStreams;
export function spawnChain(
  args: readonly string[], options: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'pipe'>, bin?: string,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnChain(args: readonly string[], options: SpawnOptions, bin?: string): ChildProcess;
export function spawnChain(args: readonly string[], options: SpawnOptions = {}, bin = 'anvil'): ChildProcess {
  const folder = mkdtempSync(join(options.env?.['TMPDIR'] ?? tmpdir(), 'xln-chain-'));
  const child = spawn(bin, [...args, '--cache-path', folder], options);
  endWithParent(child, { folder });
  return child;
}
