import { once } from 'node:events';
import { scheduler } from 'node:timers/promises';
import { errorMessage } from '../../../../support/boundary-guards';
import { createStructuredLogger } from '../../../../support/logger';
import { SHUTDOWN_HARD_DEADLINE_MS } from '../../../../support/process/parent-watch';
import { hasManagedChildExited, stopManagedChild, type ManagedChild } from '../../bootstrap/custody-bootstrap';
import type { CustodySupportState } from '../../orchestrator-types';
import { decideChildFailure, selectChildFailureReason, type ChildFailureHistory } from '../child-recovery-policy';

const meshLog = createStructuredLogger('mesh.orchestrator');

/** The pause between starts once the same failure keeps coming back. Health stays red all that time. */
const REPEATED_FAILURE_PAUSE_MS = 60_000;

/**
 * 21 s: both processes end themselves 20 s after SIGTERM and say so in the log. The second on top lets that happen
 * before SIGKILL, which would cut a last checkpoint without a word.
 * The whole stop still fits into the 60 s of pm2 (scripts/deployment/deploy-platform.sh), because the exchange stops
 * next to the hubs: HTTP drain 5 s + quiesce 5 s + pause 0.15 s + the longer of a hub (20 s + 20 s after SIGKILL)
 * and the exchange (21 s + 5 s after SIGKILL) = about 50 s.
 */
const EXCHANGE_STOP_MS = SHUTDOWN_HARD_DEADLINE_MS + 1_000;

type CustodyFailure = { name: string; code: number | null; signal: NodeJS.Signals | null; reason: string };

/** Resolves to the child that ended first. Rejects when the exchange is told to stop. */
const firstExit = async (children: readonly ManagedChild[], signal: AbortSignal): Promise<ManagedChild> => {
  const settled = new AbortController();
  try {
    return await Promise.race(
      children.map(async child => {
        if (!hasManagedChildExited(child)) {
          await once(child.proc, 'exit', { signal: AbortSignal.any([signal, settled.signal]) });
        }
        return child;
      }),
    );
  } finally {
    settled.abort();
  }
};

/**
 * Runs the exchange next to the hubs: its daemon and its service always start and stop together, because the service
 * signs in with a key that belongs to one run of the daemon. Failures are judged by the same policy as those of a hub,
 * with one difference: the exchange is a customer of the hubs, so nothing that happens to it may stop them.
 */
export const createCustodySupervisor = (onRestarted: () => void) => {
  let support: CustodySupportState | null = null;
  let run: { calledOff: AbortController; ended: Promise<void> } | null = null;

  const keepRunning = async (
    startExchange: (signal: AbortSignal) => Promise<CustodySupportState>,
    signal: AbortSignal,
    onFirstAttempt: () => void,
  ): Promise<void> => {
    let children: ManagedChild[] = [];
    let counts: ChildFailureHistory = {};
    // A child that did not end keeps its ports and its database, so the next start waits until it is gone.
    const stopChildren = async (): Promise<void> => {
      await Promise.all(children.map(child => stopManagedChild(child, { terminateTimeoutMs: EXCHANGE_STOP_MS })));
      children = [];
    };
    for (let attempt = 1; !signal.aborted; attempt += 1) {
      let failure: CustodyFailure;
      let recentStderr: string[] = [];
      try {
        await stopChildren();
        const started = await startExchange(signal);
        children = [started.custodyChild, started.daemonChild];
        support = started;
        if (attempt === 1) onFirstAttempt();
        else onRestarted();
        const ended = await firstExit(children, signal);
        support = null;
        await stopChildren();
        const { exitCode, signalCode } = ended.proc;
        recentStderr = ended.stderrLines.slice(-80);
        failure = {
          name: ended.name,
          code: exitCode,
          signal: signalCode,
          reason: selectChildFailureReason(
            ended.stderrLines,
            ended.stdoutLines,
            `${ended.name}_UNEXPECTED_EXIT`,
            signalCode,
          ),
        };
      } catch (error) {
        support = null;
        if (signal.aborted) {
          meshLog.info('custody.called_off', { cause: errorMessage(error) });
          break;
        }
        failure = { name: 'custody', code: null, signal: null, reason: errorMessage(error) };
      }
      onFirstAttempt();
      const decision = decideChildFailure(counts, { role: 'custody', ...failure });
      counts = decision.counts;
      const pauseMs = decision.action === 'fail-stop' ? REPEATED_FAILURE_PAUSE_MS : decision.backoffMs;
      meshLog.error('custody.unexpected_stop', {
        ...failure,
        reason: failure.reason.slice(0, 500),
        reasonCode: decision.reasonCode,
        fingerprint: decision.fingerprint,
        identicalFailureCount: decision.count,
        nextStartInMs: pauseMs,
        recentStderr,
      });
      await scheduler.wait(pauseMs, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
    await stopChildren();
  };

  const stop = async (): Promise<void> => {
    const current = run;
    run = null;
    if (!current) return;
    current.calledOff.abort(new Error('CUSTODY_STOPPED'));
    await current.ended;
  };

  return {
    /** Null while the exchange is not running. */
    support: (): CustodySupportState | null => support,
    /** Resolves after the first attempt, also when it failed: later attempts go on in the background. */
    start: async (startExchange: (signal: AbortSignal) => Promise<CustodySupportState>): Promise<void> => {
      await stop();
      const calledOff = new AbortController();
      await new Promise<void>(resolve => {
        const ended = keepRunning(startExchange, calledOff.signal, resolve).finally(resolve);
        run = { calledOff, ended };
      });
    },
    stop,
  };
};
