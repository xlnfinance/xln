/**
 * Gas model: gas = base + sum(perItem[param] * count[param]) + sum(oneTime[group] if any member count > 0).
 * A one-time cost is what a batch pays once for a group of operation kinds, however many
 * items follow (a cold storage slot or account that later items find warm). Fitted by least
 * squares on relative error over points measured on a local chain; validation points are
 * predicted, never fitted. Pure.
 */

export type GasPoint = { params: Record<string, number>; gas: number; validation: boolean };
export type FittedPoint = GasPoint & { predicted: number };
export type GasModelFit = {
  base: number;
  perItem: Record<string, number>;
  oneTime: Record<string, number>;
  measuredRange: Record<string, { min: number; max: number }>;
  points: FittedPoint[];
  maxRelativeError: number;
  validationMaxRelativeError: number | null;
};

const POINT = /^GAS\|([^|]+)\|([^|]*)\|(\d+)$/;

/** Parses `GAS|<model>|<param>=<n>,...|<gas>` log lines into points per model; other lines are ignored. */
export const parseGasPoints = (lines: readonly string[]): Map<string, GasPoint[]> => {
  const models = new Map<string, GasPoint[]>();
  for (const line of lines) {
    const match = POINT.exec(line.trim());
    if (!match) {
      if (line.trim().startsWith('GAS|')) throw new Error(`GAS_POINT_MALFORMED:${line}`);
      continue;
    }
    const params: Record<string, number> = {};
    let validation = false;
    for (const pair of match[2]!.split(',')) {
      const [key, raw] = pair.split('=');
      const value = Number(raw);
      if (!key || !/^[A-Za-z][A-Za-z0-9]*$/.test(key) || !Number.isSafeInteger(value) || value < 0 || key in params) {
        throw new Error(`GAS_POINT_PARAM_INVALID:${line}`);
      }
      if (key === 'validation') validation = value === 1;
      else if (value > 0) params[key] = value;
    }
    const gas = Number(match[3]);
    if (!Number.isSafeInteger(gas) || gas <= 0) throw new Error(`GAS_POINT_GAS_INVALID:${line}`);
    const points = models.get(match[1]!) ?? [];
    points.push({ params, gas, validation });
    models.set(match[1]!, points);
  }
  return models;
};

/** Gaussian elimination with partial pivoting; throws when the design cannot separate the parameters. */
export const solveLinear = (matrix: number[][], vector: number[]): number[] => {
  const n = vector.length;
  const rows = matrix.map((row, i) => [...row, vector[i]!]);
  const scale = Math.max(...matrix.flat().map(Math.abs));
  for (let column = 0; column < n; column++) {
    let pivot = column;
    for (let row = column + 1; row < n; row++) {
      if (Math.abs(rows[row]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = row;
    }
    if (!(Math.abs(rows[pivot]![column]!) > scale * 1e-9)) throw new Error(`GAS_MODEL_SINGULAR:column=${column}`);
    [rows[column], rows[pivot]] = [rows[pivot]!, rows[column]!];
    for (let row = 0; row < n; row++) {
      if (row === column) continue;
      const factor = rows[row]![column]! / rows[column]![column]!;
      for (let k = column; k <= n; k++) rows[row]![k]! -= factor * rows[column]![k]!;
    }
  }
  return rows.map((row, i) => row[n]! / row[i]!);
};

export type OneTimeGroup = { key: string; members: readonly string[] };
export type GasModelCoefficients = Pick<GasModelFit, 'base' | 'perItem' | 'oneTime'>;

const applies = (group: OneTimeGroup, params: Record<string, number>): boolean =>
  group.members.some(member => (params[member] ?? 0) > 0);

export const predictGas = (
  model: GasModelCoefficients,
  groups: readonly OneTimeGroup[],
  params: Record<string, number>,
): number => {
  const items = Object.entries(params).reduce((gas, [key, count]) => {
    const cost = model.perItem[key];
    if (cost === undefined) throw new Error(`GAS_MODEL_PARAM_UNKNOWN:${key}`);
    return gas + cost * count;
  }, model.base);
  return groups.reduce((gas, group) => {
    const cost = model.oneTime[group.key];
    if (cost === undefined) throw new Error(`GAS_MODEL_GROUP_UNKNOWN:${group.key}`);
    return applies(group, params) ? gas + cost : gas;
  }, items);
};

const relativeError = (point: FittedPoint): number => Math.abs(point.predicted - point.gas) / point.gas;
const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;

/**
 * @param paramOrder every parameter the model publishes; each must appear in a fitted point.
 * @param groups one-time costs; the measured points must tell each group apart from the base.
 */
export const fitGasModel = (
  points: readonly GasPoint[],
  paramOrder: readonly string[],
  groups: readonly OneTimeGroup[],
): GasModelFit => {
  const training = points.filter(point => !point.validation);
  for (const point of points) {
    const unknown = Object.keys(point.params).find(key => !paramOrder.includes(key));
    if (unknown) throw new Error(`GAS_MODEL_PARAM_UNDECLARED:${unknown}`);
  }
  const stray = groups.flatMap(group => group.members).find(key => !paramOrder.includes(key));
  if (stray) throw new Error(`GAS_MODEL_GROUP_MEMBER_UNDECLARED:${stray}`);
  const width = paramOrder.length + groups.length + 1;
  const normal = Array.from({ length: width }, () => new Array<number>(width).fill(0));
  const rhs = new Array<number>(width).fill(0);
  for (const point of training) {
    // Dividing a row by its gas turns absolute residuals into relative ones.
    const row = [
      1,
      ...paramOrder.map(key => point.params[key] ?? 0),
      ...groups.map(group => (applies(group, point.params) ? 1 : 0)),
    ].map(value => value / point.gas);
    for (let i = 0; i < width; i++) {
      rhs[i]! += row[i]!;
      for (let j = 0; j < width; j++) normal[i]![j]! += row[i]! * row[j]!;
    }
  }
  const [base, ...costs] = solveLinear(normal, rhs).map(Math.round);
  const perItem = Object.fromEntries(paramOrder.map((key, i) => [key, costs[i]!]));
  const oneTime = Object.fromEntries(groups.map((group, i) => [group.key, costs[paramOrder.length + i]!]));
  if (base! <= 0 || costs.some(cost => cost <= 0)) {
    throw new Error(`GAS_MODEL_NON_POSITIVE:base=${base}:${JSON.stringify({ ...perItem, ...oneTime })}`);
  }
  const coefficients = { base: base!, perItem, oneTime };
  const fitted = points.map(point => ({ ...point, predicted: predictGas(coefficients, groups, point.params) }));
  const validation = fitted.filter(point => point.validation);
  const measuredRange = Object.fromEntries(paramOrder.map(key => {
    const counts = training.map(point => point.params[key] ?? 0).filter(count => count > 0);
    if (!counts.length) throw new Error(`GAS_MODEL_PARAM_UNMEASURED:${key}`);
    return [key, { min: Math.min(...counts), max: Math.max(...counts) }];
  }));
  return {
    base: base!,
    perItem,
    oneTime,
    measuredRange,
    points: fitted,
    maxRelativeError: round6(Math.max(...fitted.map(relativeError))),
    validationMaxRelativeError: validation.length ? round6(Math.max(...validation.map(relativeError))) : null,
  };
};
