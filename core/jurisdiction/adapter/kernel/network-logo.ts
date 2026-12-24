import {
  requireBoundaryRecord,
  requireBoolean,
  requireExactBoundaryKeys,
  requireFiniteNumber,
  requireString,
} from '../../../protocol/boundary-validation';

/**
 * The sign of a network, as its configuration draws it on a square of 32 by 32. It is a drawing and never an address: a
 * picture from another server would tell its owner who looks at which network, and could change after a release.
 */
export type NetworkLogo = Readonly<{
  back: string;
  /** Keeps the edge of a sign that is nearly as dark or as light as the page. */
  ring?: boolean;
  shapes: readonly Readonly<{ d: string; fill?: string; stroke?: string; width?: number; opacity?: number }>[];
}>;

const MAX_SHAPES = 8;
const MAX_SHAPE_LENGTH = 1_000;

const colour = (value: unknown, code: string): string => {
  const text = requireString(value, code);
  if (!/^#[0-9a-f]{6}$/i.test(text)) throw new Error(code);
  return text;
};

/** Anybody who runs a site can write this record, so only path letters, numbers and plain colours pass. */
export const decodeNetworkLogo = (value: unknown, code: string): NetworkLogo => {
  const logo = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(logo, ['back', 'shapes'], ['ring'], `${code}_FIELDS`);
  const shapes = logo['shapes'];
  if (!Array.isArray(shapes) || shapes.length === 0 || shapes.length > MAX_SHAPES) throw new Error(`${code}_SHAPES`);
  return {
    back: colour(logo['back'], `${code}_BACK`),
    ...(logo['ring'] === undefined ? {} : { ring: requireBoolean(logo['ring'], `${code}_RING`) }),
    shapes: shapes.map(raw => {
      const shape = requireBoundaryRecord(raw, `${code}_SHAPE`);
      requireExactBoundaryKeys(shape, ['d'], ['fill', 'stroke', 'width', 'opacity'], `${code}_SHAPE_FIELDS`);
      const d = requireString(shape['d'], `${code}_PATH`);
      if (d.length > MAX_SHAPE_LENGTH || !/^M[MLHVCSQTAZ\d\s,.-]*$/i.test(d)) throw new Error(`${code}_PATH`);
      const opacity = shape['opacity'] === undefined ? undefined : requireFiniteNumber(shape['opacity'], `${code}_OPACITY`, 0);
      const width = shape['width'] === undefined ? undefined : requireFiniteNumber(shape['width'], `${code}_WIDTH`, 0);
      if ((opacity ?? 0) > 1 || (width ?? 0) > 32) throw new Error(`${code}_SHAPE`);
      return {
        d,
        ...(shape['fill'] === undefined ? {} : { fill: colour(shape['fill'], `${code}_FILL`) }),
        ...(shape['stroke'] === undefined ? {} : { stroke: colour(shape['stroke'], `${code}_STROKE`) }),
        ...(width === undefined ? {} : { width }),
        ...(opacity === undefined ? {} : { opacity }),
      };
    }),
  };
};
