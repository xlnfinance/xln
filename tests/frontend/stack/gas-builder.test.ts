import { describe, expect, test } from 'bun:test';
import {
  GWEI_DECIMALS, USD_DECIMALS, batchGas, capShareBps, extrapolated, feeOf, formatBps, limitViolations, parseCount, parseDecimal,
} from '../../../frontend/src/lib/stack/gas-builder';
import { gasOf, sourceUrl, stackData } from '../../../frontend/src/lib/stack/stack-data';

const { model, measured, limits } = stackData;
const labelOf = (key: string): string => key;
const counts = (set: Record<string, number>): Record<string, number> =>
  ({ ...Object.fromEntries(model.params.map(param => [param.key, param.min])), ...set });

describe('gas builder inputs', () => {
  const transfers = { key: 'r2rNew', label: 'Transfers', min: 0 };
  test('counts are whole numbers within range; empty means the minimum', () => {
    expect(parseCount('', { ...transfers, min: 1 })).toEqual({ ok: true, value: 1 });
    expect(parseCount(' 12 ', transfers)).toEqual({ ok: true, value: 12 });
    for (const bad of ['-1', '1.5', '1e3', 'NaN', 'Infinity', '12345678']) expect(parseCount(bad, transfers).ok).toBe(false);
    expect(parseCount('0', { ...transfers, min: 1 }).ok).toBe(false);
    expect(parseCount('2', { ...transfers, flag: true }).ok).toBe(false);
  });

  test('prices are exact decimals, never floats', () => {
    expect(parseDecimal('0.5', GWEI_DECIMALS, 'Gas price')).toEqual({ ok: true, value: 500_000_000n });
    expect(parseDecimal('3000', USD_DECIMALS, 'Price')).toEqual({ ok: true, value: 3_000_000_000n });
    expect(parseDecimal('', USD_DECIMALS, 'Price')).toEqual({ ok: true, value: null });
    for (const bad of ['-1', '1e9', 'abc', '.5', '1.0000000001', '1,5']) expect(parseDecimal(bad, GWEI_DECIMALS, 'Gas price').ok).toBe(false);
  });
});

describe('gas builder arithmetic on the committed model', () => {
  test('reproduces every measured point within the stated error', () => {
    for (const point of measured.model.points) {
      const predicted = batchGas(point.params, measured.model, model.oneTime);
      expect(predicted).toBe(point.predicted);
      expect(Math.abs(predicted - point.gas) / point.gas).toBeLessThanOrEqual(measured.model.maxRelativeError + 1e-6);
    }
  });

  test('more items cost more, and counts past the measured range are flagged', () => {
    const one = batchGas(counts({ r2rExisting: 1 }), measured.model, model.oneTime);
    const two = batchGas(counts({ r2rExisting: 2 }), measured.model, model.oneTime);
    expect(two - one).toBe(measured.model.perItem['r2rExisting']!);
    expect(extrapolated(counts({ r2rExisting: 2 }), measured.model)).toEqual([]);
    const beyond = (measured.model.measuredRange['r2rExisting']?.max ?? 0) + 1;
    expect(extrapolated(counts({ r2rExisting: beyond }), measured.model)).toEqual(['r2rExisting']);
  });

  test('contract limits come from the Solidity constants', () => {
    expect(limitViolations(counts({ r2rExisting: 1 }), model.constraints, limits, labelOf)).toEqual([]);
    for (const constraint of model.constraints) {
      const limit = limits[constraint.limit]!;
      const over = counts({ ...(constraint.per ? { [constraint.per]: 1 } : {}), [constraint.of[0]!]: limit + 1 });
      expect(limitViolations(over, model.constraints, limits, labelOf).some(message => message.includes(constraint.limit))).toBe(true);
    }
    expect(() => limitViolations({}, [{ limit: 'MAX_NOTHING', of: ['x'] }], limits, labelOf)).toThrow('GAS_BUILDER_LIMIT_UNKNOWN');
  });

  test('fees and cap shares are exact', () => {
    // 100,000 gas at 2 gwei = 0.0002 native; at $3,000 that is $0.60.
    expect(feeOf(100_000, 2_000_000_000n, 3_000_000_000n)).toEqual({ native: '0.0002', usd: '$0.6' });
    expect(feeOf(16_777_216, 50_000_000_000n, 3_000_000_000n)).toEqual({ native: '0.8388608', usd: '$2,516.58' });
    expect(feeOf(21_000, 0n, null)).toEqual({ native: '0', usd: null });
    expect(formatBps(capShareBps(16_777_216, 16_777_216))).toBe('100.00%');
    expect(formatBps(capShareBps(16_777_217, 16_777_216))).toBe('100.01%');
  });
});

describe('stack data', () => {
  test('links point at the pinned commit and unmeasured functions have no gas', () => {
    const depository = stackData.units.find(unit => unit.name === 'Depository')!;
    const processBatch = depository.functions.find(fn => fn.name === 'processBatch')!;
    expect(gasOf(depository, processBatch)!.calls).toBeGreaterThan(0);
    expect(sourceUrl(processBatch.sourcePath, processBatch.line)).toBe(
      `https://github.com/xlnfinance/xln/blob/${stackData.sourceCommit}/jurisdictions/solidity/Depository.sol#L${processBatch.line}`);
    const court = stackData.units.find(unit => unit.name === 'Court')!;
    expect(court.functions.every(fn => gasOf(court, fn) === undefined)).toBe(true);
    expect(sourceUrl('jurisdictions/node_modules/@openzeppelin/x.sol', null)).toBeUndefined();
  });
});
