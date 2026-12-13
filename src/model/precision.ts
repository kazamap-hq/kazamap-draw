import type { Position } from "geojson";

/** Default coordinate precision: 7 decimal places (about 1cm) */
export const DEFAULT_PRECISION = 7;

/** Upper limit of the precision. Longitude 180 times 10^12 still fits in 2^53 */
export const MAX_PRECISION = 12;

/** Checks the precision setting. Out of range is the caller's mistake, so it throws (no silent fixing) */
export function CheckPrecision(precision: number): number {
  if (!Number.isInteger(precision) || precision < 0 || precision > MAX_PRECISION) {
    throw new RangeError(`precision must be an integer from 0 to ${MAX_PRECISION}: ${precision}`);
  }
  return precision;
}

/** The only function that rounds to precision (only rounds, never rejects for precision). -0 becomes 0 */
export function Round(v: number, precision: number): number {
  const f = 10 ** precision;
  return Math.round(v * f) / f + 0;
}

/** A new array with the position's longitude and latitude rounded. The third value onwards (altitude etc.) stays as it is */
export function RoundPosition(p: Position, precision: number): Position {
  const out = p.slice();
  out[0] = Round(p[0]!, precision);
  out[1] = Round(p[1]!, precision);
  return out;
}
