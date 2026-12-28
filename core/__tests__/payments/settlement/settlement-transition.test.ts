import { describe, test } from 'bun:test';
import { registerScheduler } from './transition/scheduler';
import { registerDeferredApproval } from './transition/deferred-approval';
import { registerWorkspace } from './transition/workspace';
import { registerApprovalPolicy } from './transition/approval-policy';
import { registerExecution } from './transition/execution';
import { registerHolds } from './transition/holds';
import { registerFinality } from './transition/finality';
import { registerRecovery } from './transition/recovery';

// Register synchronously in the original suite. Bun discovers this file once and owns every case.
describe('atomic settlement Account transition', () => {
  registerScheduler(test);
  registerDeferredApproval(test);
  registerWorkspace(test);
  registerApprovalPolicy(test);
  registerExecution(test);
  registerHolds(test);
  registerFinality(test);
  registerRecovery(test);
});
