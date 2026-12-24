import { createStructuredLogger } from '../../../support/logger';
import type { RuntimeReplica } from '../../../runtime/types';

const serverLog = createStructuredLogger('server');

/**
 * Ends this process when its Runtime halts. For a daemon that another process started and starts again: that one only
 * sees that its child has ended, and a halted Runtime that still answers would stay so for good. The timer lets
 * whoever halted the Runtime write its own report first.
 */
export const exitWhenRuntimeHalts = (env: RuntimeReplica): void => {
  const state = (env.infrastructure ??= {});
  (state.runtimeHaltCallbacks ??= new Set()).add(() => {
    serverLog.error('runtime.halted', { error: state.fatalDebugPayload?.message, height: env.state.height });
    setTimeout(() => process.exit(1), 0);
  });
};
