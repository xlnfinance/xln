import type { ChildProcess } from 'node:child_process';
import { scheduler } from 'node:timers/promises';
import { isChildAlive } from '../../../support/process/child-alive';
import { requestChildQuiesce } from '../../api/server/stop/node-runtime-quiesce';

type QuiesceChildrenOptions = Readonly<{
  children: ReadonlyArray<{ proc: ChildProcess | null; apiPort: number }>;
  host: string;
  rounds: number;
  timeoutMs: number;
  pauseMs: number;
  rememberControlledStop: (proc: ChildProcess | null) => void;
  log: Parameters<typeof requestChildQuiesce>[2];
}>;

export const quiesceChildren = async (options: QuiesceChildrenOptions): Promise<void> => {
  // Initial reset often has no owned children yet. Do not probe random old listeners on the same ports.
  const live = options.children.filter(child => isChildAlive(child.proc));
  // Their exit is wanted from here on. One during the rounds must not plan a new start.
  for (const child of live) options.rememberControlledStop(child.proc);
  for (let round = 0; round < options.rounds && live.length > 0; round += 1) {
    await Promise.all(live.map(child => requestChildQuiesce(
      `http://${options.host}:${child.apiPort}/api/control/core/quiesce`, options.timeoutMs, options.log,
    )));
    await scheduler.wait(options.pauseMs);
  }
};
