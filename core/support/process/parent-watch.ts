import { readFileSync } from 'node:fs';
import { createStructuredLogger } from '../logger';

const DEFAULT_PARENT_WATCH_MS = 5_000;
const parentWatchLog = createStructuredLogger('orchestrator.parent_watch');

/**
 * Invariant I3, the child's side: a managed child is gone at most this long after it starts to stop, whether its
 * graceful shutdown ends or not. Nothing outside ends a child by name or port, so a child that hung in shutdown
 * would keep its port and every later start of the stack would fail on it.
 * 20 s is the grace the orchestrator itself gives a child before SIGKILL (CHILD_GRACEFUL_SHUTDOWN_MS). With the
 * watch interval of at most 5 s a child is gone at most 25 s after its parent died; the rollout waits 60 s for
 * the stack's ports and a managed start 30 s (scripts/deployment/deploy-platform.sh, scripts/operations/start-server.sh).
 */
export const SHUTDOWN_HARD_DEADLINE_MS = 20_000;

let shutdownDeadline: ReturnType<typeof setTimeout> | null = null;

/**
 * Call when a shutdown starts: on SIGTERM, on SIGINT and (done by the watch below) on parent loss. The first
 * call sets the deadline and later calls change nothing. The timer does not keep an idle process alive.
 */
export const armShutdownDeadline = (label: string, deadlineMs: number = SHUTDOWN_HARD_DEADLINE_MS): void => {
  if (shutdownDeadline !== null) return;
  shutdownDeadline = setTimeout(() => {
    parentWatchLog.error('shutdown_deadline_exceeded', { label, deadlineMs });
    process.exit(1);
  }, deadlineMs);
  shutdownDeadline.unref?.();
};

const readLinuxProcessStartTicks = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const endComm = stat.lastIndexOf(')');
    if (endComm < 0) return null;
    const fields = stat.slice(endComm + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
};

export const startParentLivenessWatch = (
  label: string,
  parentPidRaw: string | number | undefined,
  onParentLost: () => void,
  intervalMs: number = DEFAULT_PARENT_WATCH_MS,
  deadlineMs: number = SHUTDOWN_HARD_DEADLINE_MS,
): (() => void) => {
  const parentLost = (): void => {
    armShutdownDeadline(label, deadlineMs);
    onParentLost();
  };
  const parentPid = Number(parentPidRaw || 0);
  if (!Number.isInteger(parentPid) || parentPid <= 1) {
    if (process.env['XLN_ALLOW_ORPHAN_RUNTIME'] === '1') {
      parentWatchLog.warn('disabled_missing_parent_pid', { label, parentPidRaw });
      return () => {};
    }
    let stopping = false;
    queueMicrotask(() => {
      if (stopping) return;
      stopping = true;
      parentWatchLog.error('missing_parent_pid', { label, parentPidRaw });
      parentLost();
    });
    return () => {
      stopping = true;
    };
  }

  const parentStartTicks = readLinuxProcessStartTicks(parentPid);
  let stopping = false;
  const timer = setInterval(() => {
    if (stopping) return;
    if (process.ppid === 1) {
      stopping = true;
      parentWatchLog.error('parent_missing_ppid_one', { label, parentPid });
      parentLost();
      return;
    }
    try {
      process.kill(parentPid, 0);
      const currentStartTicks = readLinuxProcessStartTicks(parentPid);
      if (parentStartTicks && currentStartTicks && currentStartTicks !== parentStartTicks) {
        stopping = true;
        parentWatchLog.error('parent_pid_reused', { label, parentPid });
        parentLost();
      }
    } catch {
      stopping = true;
      parentWatchLog.error('parent_pid_missing', { label, parentPid });
      parentLost();
    }
  }, intervalMs);

  timer.unref?.();

  return () => {
    stopping = true;
    clearInterval(timer);
  };
};
