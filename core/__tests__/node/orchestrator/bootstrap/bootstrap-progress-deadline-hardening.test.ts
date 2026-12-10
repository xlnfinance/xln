import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateBootstrapProgressDeadline,
  isBootstrapWorkWithinDeadline,
  updateBootstrapWorkStartedAt,
} from '../../../../node/orchestrator/bootstrap/bootstrap-progress-deadline';

describe('bootstrap-progress-deadline hardening', () => {
  it('rejects null/non-object previous and prototype-inherited signature or lastProgressAt', () => {
    assert.throws(
      () => evaluateBootstrapProgressDeadline(null as never, 'sig', 1000, 500),
      /BOOTSTRAP_PROGRESS_PREVIOUS_INVALID/,
    );
    assert.throws(
      () => evaluateBootstrapProgressDeadline([] as never, 'sig', 1000, 500),
      /BOOTSTRAP_PROGRESS_PREVIOUS_INVALID/,
    );

    const inheritedSig = Object.assign(Object.create({ signature: 'sig' }), { lastProgressAt: 100 });
    assert.throws(
      () => evaluateBootstrapProgressDeadline(inheritedSig, 'sig', 1000, 500),
      /BOOTSTRAP_PROGRESS_SIGNATURE_INVALID/,
    );

    const inheritedLastAt = Object.assign(Object.create({ lastProgressAt: 100 }), { signature: 'sig' });
    assert.throws(
      () => evaluateBootstrapProgressDeadline(inheritedLastAt, 'sig', 1000, 500),
      /BOOTSTRAP_PROGRESS_LAST_AT_INVALID/,
    );
  });

  it('rejects non-string signatures that would otherwise bypass stall detection via !==', () => {
    for (const bad of [{}, null, undefined, 123, Symbol('sig'), Object.create(null)]) {
      assert.throws(
        () => evaluateBootstrapProgressDeadline({ signature: 'sig', lastProgressAt: 100 }, bad as never, 1000, 500),
        /BOOTSTRAP_PROGRESS_SIGNATURE_INVALID/,
      );
      assert.throws(
        () => evaluateBootstrapProgressDeadline({ signature: bad as never, lastProgressAt: 100 }, 'sig', 1000, 500),
        /BOOTSTRAP_PROGRESS_SIGNATURE_INVALID/,
      );
    }
  });

  it('enforces strict boolean hasWork in updateBootstrapWorkStartedAt', () => {
    for (const bad of ['false', 'true', 1, 0, '', {}, null, undefined, Symbol('w')]) {
      assert.throws(
        () => updateBootstrapWorkStartedAt(100, bad as never, 200),
        /BOOTSTRAP_WORK_HAS_WORK_INVALID/,
      );
    }
    assert.equal(updateBootstrapWorkStartedAt(100, false, 200), null);
    assert.equal(updateBootstrapWorkStartedAt(null, true, 200), 200);
  });

  it('safe-formats Symbol and null-prototype inputs instead of throwing raw TypeError', () => {
    assert.throws(
      () => evaluateBootstrapProgressDeadline({ signature: 'a', lastProgressAt: 10 }, 'a', Symbol('n') as never, 100),
      /BOOTSTRAP_PROGRESS_NOW_INVALID:Symbol\(n\)/,
    );
    assert.throws(
      () => evaluateBootstrapProgressDeadline({ signature: 'a', lastProgressAt: 10 }, 'a', 20, Object.create(null) as never),
      /BOOTSTRAP_PROGRESS_TIMEOUT_INVALID/,
    );
    assert.throws(
      () => isBootstrapWorkWithinDeadline(Symbol('s') as never, 100, 50),
      /BOOTSTRAP_WORK_STARTED_AT_INVALID:Symbol\(s\)/,
    );
    assert.throws(
      () => isBootstrapWorkWithinDeadline(10, 100, Symbol('t') as never),
      /BOOTSTRAP_WORK_TIMEOUT_INVALID:Symbol\(t\)/,
    );
  });

  it('preserves normal stall detection and work-deadline behavior', () => {
    const stalled = evaluateBootstrapProgressDeadline({ signature: 's1', lastProgressAt: 100 }, 's1', 600, 500);
    assert.equal(stalled.progressed, false);
    assert.equal(stalled.stalled, true);
    assert.equal(stalled.idleMs, 500);

    const progressed = evaluateBootstrapProgressDeadline({ signature: 's1', lastProgressAt: 100 }, 's2', 600, 500);
    assert.equal(progressed.progressed, true);
    assert.equal(progressed.stalled, false);
    assert.equal(progressed.lastProgressAt, 600);

    assert.equal(isBootstrapWorkWithinDeadline(100, 599, 500), true);
    assert.equal(isBootstrapWorkWithinDeadline(100, 600, 500), false);
    assert.equal(isBootstrapWorkWithinDeadline(null, 600, 500), false);
  });
});
