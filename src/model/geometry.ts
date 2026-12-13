import type { Position } from "geojson";
import type { DrawFeature, EditableGeometry, EditableType } from "./types.js";

// A view that handles every type as the same three-level nesting [part][ring][index].
// Coordinate arrays are wrapped, not copied (for Polygon and MultiPolygon it is coordinates itself)

export type Parts = Position[][][];

export function ToParts(g: EditableGeometry): Parts {
  switch (g.type) {
    case "Point":
      return [[[g.coordinates]]];
    case "MultiPoint":
      return g.coordinates.map((p) => [[p]]);
    case "LineString":
      return [[g.coordinates]];
    case "MultiLineString":
      return g.coordinates.map((l) => [l]);
    case "Polygon":
      return [g.coordinates];
    case "MultiPolygon":
      return g.coordinates;
  }
}

export function FromParts(type: EditableType, parts: Parts): EditableGeometry {
  switch (type) {
    case "Point":
      return { type, coordinates: parts[0]![0]![0]! };
    case "MultiPoint":
      return { type, coordinates: parts.map((p) => p[0]![0]!) };
    case "LineString":
      return { type, coordinates: parts[0]![0]! };
    case "MultiLineString":
      return { type, coordinates: parts.map((p) => p[0]!) };
    case "Polygon":
      return { type, coordinates: parts[0]! };
    case "MultiPolygon":
      return { type, coordinates: parts };
  }
}

/** Whether it is a polygon type (rings are assumed closed, and the last position is treated as a copy of 0) */
export function IsAreal(type: EditableType): boolean {
  return type === "Polygon" || type === "MultiPolygon";
}

export function IsMulti(type: EditableType): boolean {
  return type === "MultiPoint" || type === "MultiLineString" || type === "MultiPolygon";
}

export function SamePosition(a: Position, b: Position): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function IsClosedRing(ring: Position[]): boolean {
  return ring.length > 0 && SamePosition(ring[0]!, ring[ring.length - 1]!);
}

/** Number of addressable vertices (a ring excludes the closing position) */
export function VertexCount(type: EditableType, ring: Position[]): number {
  return IsAreal(type) ? Math.max(ring.length - 1, 0) : ring.length;
}

/**
 * The feature with only its geometry replaced. id, properties and so on stay.
 * bbox (on both the feature and the geometry) is dropped since it goes stale (it is computed from the shape, not part of it)
 */
export function WithGeometry(f: DrawFeature, g: EditableGeometry): DrawFeature {
  const { bbox: _fb, ...rest } = f;
  const { bbox: _gb, type: _t, coordinates: _c, ...geomRest } = f.geometry;
  return { ...rest, geometry: { ...geomRest, ...g } as EditableGeometry };
}
