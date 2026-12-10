import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CROSS_J_LEG_MARGIN,
  assertCrossJDeadlines,
  crossJDeadlines,
  parseCrossJDeadlines,
} from '../../../extensions/cross-j/deadlines';
import { toUnixMs } from '../../../protocol/units';

describe('cross-j deadlines hardening', () => {
  it('computes valid source and target deadlines with 3600s margin', () => {
    const res = crossJDeadlines(toUnixMs(1_700_000_000_500));
    assert.equal(res.source, 1_700_000_000);
    assert.equal(res.target, 1_700_000_000 + CROSS_J_LEG_MARGIN);
  });

  it('rejects NaN, Infinity, negative, fractional, and <1000ms inputs in crossJDeadlines', () => {
    for (const bad of [NaN, Infinity, -Infinity, -1000, 0, 999, 1000.5, '1700000000000', null, undefined, Symbol('x')]) {
      assert.throws(
        () => crossJDeadlines(bad as never),
        /CROSS_J_DEADLINE_MISSING/,
      );
    }
  });

  it('rejects null/non-object route and prototype-inherited expiresAt in parseCrossJDeadlines', () => {
    assert.throws(() => parseCrossJDeadlines(null as never), /CROSS_J_DEADLINE_MISSING/);
    assert.throws(() => parseCrossJDeadlines(undefined as never), /CROSS_J_DEADLINE_MISSING/);
    assert.throws(() => parseCrossJDeadlines([] as never), /CROSS_J_DEADLINE_MISSING/);

    const inherited = Object.create({ expiresAt: 1_700_000_000_000 });
    assert.throws(() => parseCrossJDeadlines(inherited), /CROSS_J_DEADLINE_MISSING/);
  });

  it('allows routes with neither sourcePull nor targetPull when expiresAt is valid', () => {
    assert.doesNotThrow(() =>
      assertCrossJDeadlines({ expiresAt: 1_700_000_000_000 } as never),
    );
  });

  it('rejects prototype-inherited pull objects or inherited deadline fields in assertCrossJDeadlines', () => {
    const validSource = 1_700_000_000;
    const validTarget = validSource + CROSS_J_LEG_MARGIN;

    const inheritedDeadlineSource = Object.create({ deadline: validSource });
    assert.throws(
      () =>
        assertCrossJDeadlines({
          expiresAt: 1_700_000_000_000,
          sourcePull: inheritedDeadlineSource,
          targetPull: { deadline: validTarget },
        } as never),
      /CROSS_J_DEADLINE_ORDER/,
    );

    const inheritedDeadlineTarget = Object.create({ deadline: validTarget });
    assert.throws(
      () =>
        assertCrossJDeadlines({
          expiresAt: 1_700_000_000_000,
          sourcePull: { deadline: validSource },
          targetPull: inheritedDeadlineTarget,
        } as never),
      /CROSS_J_DEADLINE_ORDER/,
    );
  });

  it('rejects missing one pull leg, non-object pulls, or mismatched deadlines', () => {
    const validSource = 1_700_000_000;
    const validTarget = validSource + CROSS_J_LEG_MARGIN;

    assert.throws(
      () =>
        assertCrossJDeadlines({
          expiresAt: 1_700_000_000_000,
          sourcePull: { deadline: validSource },
        } as never),
      /CROSS_J_DEADLINE_ORDER/,
    );

    assert.throws(
      () =>
        assertCrossJDeadlines({
          expiresAt: 1_700_000_000_000,
          sourcePull: null,
          targetPull: { deadline: validTarget },
        } as never),
      /CROSS_J_DEADLINE_ORDER/,
    );

    assert.throws(
      () =>
        assertCrossJDeadlines({
          expiresAt: 1_700_000_000_000,
          sourcePull: { deadline: validSource },
          targetPull: { deadline: validTarget - 1 },
        } as never),
      /CROSS_J_DEADLINE_ORDER/,
    );

    assert.doesNotThrow(() =>
      assertCrossJDeadlines({
        expiresAt: 1_700_000_000_000,
        sourcePull: { deadline: validSource },
        targetPull: { deadline: validTarget },
      } as never),
    );
  });
});
