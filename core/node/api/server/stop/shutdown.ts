import type { JAdapter } from '../../../../jurisdiction/adapter';
import { closeInfraDb, closeRuntimeDb } from '../../../../runtime';
import type { RuntimeReplica } from '../../../../runtime/types';
import { createStructuredLogger } from '../../../../support/logger';
import { flushDiagnosticsJournalWithoutCleanMarker, stopDiagnosticsJournalCleanly } from '../../../diagnostics/http-journal';
import { armShutdownDeadline } from '../../../../support/process/parent-watch';
import { quiesceNodeRuntime } from './node-runtime-quiesce';

const serverLog = createStructuredLogger('server');

type ReadyServer = Readonly<{
  env: RuntimeReplica;
  jAdapter: JAdapter | null;
  server: { stop(closeActiveConnections?: boolean): unknown };
}>;

const stopReadyServer = async ({ env, jAdapter, server }: ReadyServer): Promise<void> => {
  const failures: string[] = [];
  // The port closes last: the launcher starts another version as soon as nothing answers here, and that version
  // opens the same databases.
  for (const [label, cleanup] of [
    ['quiesce', () => quiesceNodeRuntime(env, { workTimeoutMs: 5_000, loopTimeoutMs: 5_000 })],
    ['jurisdiction', async () => jAdapter?.close()],
    ['runtime_db', () => closeRuntimeDb(env)],
    ['infra_db', () => closeInfraDb(env)],
    ['server', async () => server.stop(true)],
  ] as const) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(`${label}:${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    // Nothing is lost: the frames are in the WAL. But only this version is sure to repeat them.
    serverLog.error('shutdown.unclean', { failures });
    flushDiagnosticsJournalWithoutCleanMarker();
    process.exit(1);
  }
  serverLog.info('shutdown.clean', { height: env.state.height });
  stopDiagnosticsJournalCleanly();
  process.exit(0);
};

/**
 * A stop leaves a checkpoint, because the next start can be another version, and only the version that wrote a
 * frame is sure to repeat it to the same hash. Call this once the server is ready: a node that is still starting
 * ends at once and its WAL stays the source, see refuseQuiesceDuringBootstrap.
 */
export const stopServerWithCheckpoint = (ready: ReadyServer): void => {
  let started = false;
  const stop = (): void => {
    armShutdownDeadline('runtime-server');
    if (started) return;
    started = true;
    void stopReadyServer(ready);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
};
