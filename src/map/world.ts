import type { Position } from "geojson";
import type { Map as MapLibreMap } from "maplibre-gl";

// Longitudes across world copies. MapLibre draws the world again every 360° (`renderWorldCopies`) and does not wrap
// what it unprojects: on a copy, or past the antimeridian, a point of the screen has a longitude outside ±180. And it
// wraps the view's center back into ±180 after a pan, so the same place on screen can come with another longitude
// later. The value keeps its own longitudes (they are never rewritten); what comes from the pointer is brought next to
// what it works on (UnwrapLng), and what is measured on screen is projected at the copy near the pointer (ProjectNear).
// Shapes wider than 180° are not handled (each vertex goes to the copy nearest its reference).

/** The longitude of the same place (360° × n away) nearest to `ref` */
export function UnwrapLng(lng: number, ref: number): number {
  const shift = 360 * Math.round((ref - lng) / 360);
  return lng + shift + 0;
}

/** A copy of the position with its longitude brought next to `ref` (the rest as it is) */
export function UnwrapPosition(p: Position, ref: number): Position {
  const lng = UnwrapLng(p[0]!, ref);
  if (lng === p[0]) return p;
  const out = p.slice();
  out[0] = lng;
  return out;
}

/** The longitude wrapped into [-180, 180] (180 stays 180) */
export function WrapLng(lng: number): number {
  if (lng >= -180 && lng <= 180) return lng;
  return ((((lng + 180) % 360) + 360) % 360) - 180 + 0;
}

/** Where a position is on screen, at the copy whose longitude is nearest to `ref` (a longitude of the screen) */
export function ProjectNear(map: MapLibreMap, p: Position, ref: number): { x: number; y: number } {
  return map.project([UnwrapLng(p[0]!, ref), p[1]!]);
}

/** The longitude of a geometry's first position (undefined when it has none) */
export function FirstLng(g: { coordinates: unknown }): number | undefined {
  let c = g.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && typeof c[0] === "number" ? c[0] : undefined;
}
