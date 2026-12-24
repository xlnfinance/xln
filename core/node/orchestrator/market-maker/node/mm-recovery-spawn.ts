import type { ChildProcess } from 'node:child_process';
import { errorMessage } from '../../../../support/boundary-guards';
import type { MarketMakerChild } from '../../orchestrator-types';

export type MarketMakerStartDeps = {
  marketMakerChild: MarketMakerChild;
  shouldAbortSpawn: () => boolean;
  spawnMarketMaker: () => Promise<void>;
  waitForMarketMakerSelfReady: () => Promise<void>;
  rememberControlledStop: (proc: ChildProcess | null) => void;
  stopProcess: (proc: ChildProcess | null) => Promise<void>;
  onSpawnFailed: (reason: string) => void;
};

/**
 * Start the MM once and report whether it answers. Nothing is thrown: the Hubs
 * run without the MM, and an error that left here would end the orchestrator and
 * every Hub with it. `onSpawnFailed` keeps the reason and plans the next start.
 */
export const startMarketMaker = async (deps: MarketMakerStartDeps): Promise<boolean> => {
  const { marketMakerChild } = deps;
  if (deps.shouldAbortSpawn()) return false;
  try {
    await deps.spawnMarketMaker();
    await deps.waitForMarketMakerSelfReady();
    return true;
  } catch (error) {
    // The exit of the process already planned the next start, or a reset owns the MM now.
    if (marketMakerChild.restartTimer || deps.shouldAbortSpawn()) return false;
    const failedProc = marketMakerChild.proc;
    marketMakerChild.proc = null;
    deps.rememberControlledStop(failedProc);
    let reason = errorMessage(error);
    try {
      await deps.stopProcess(failedProc);
    } catch (stopError) {
      // The next start stops what is left of this process before it opens the same store.
      reason = `${reason}; ${errorMessage(stopError)}`;
    }
    if (!deps.shouldAbortSpawn()) deps.onSpawnFailed(reason);
    return false;
  }
};

/**
 * Plan the next start. The pause includes the time that the storage lease of a
 * crashed MM stays valid. It is one timer, so a stop of the children or a newer
 * failure replaces the whole wait and two MMs never start side by side.
 */
export const scheduleMarketMakerRecoverySpawn = (
  deps: MarketMakerStartDeps & { fencingGraceMs: number; backoffMs: number; onSpawned: () => void },
): void => {
  const { marketMakerChild } = deps;
  if (marketMakerChild.restartTimer) clearTimeout(marketMakerChild.restartTimer);
  marketMakerChild.restartTimer = setTimeout(() => {
    marketMakerChild.restartTimer = null;
    void startMarketMaker(deps).then(started => {
      if (started) deps.onSpawned();
    });
  }, deps.backoffMs + deps.fencingGraceMs);
};
