import type { ChildProcess } from 'node:child_process';

/** A signal kill (OOM, SIGKILL) leaves exitCode null and sets only signalCode. */
export const isChildAlive = (proc: Pick<ChildProcess, 'exitCode' | 'signalCode'> | null | undefined): boolean =>
  proc?.exitCode === null && proc.signalCode === null;
