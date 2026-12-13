import type { LineString, Position } from "geojson";
import { booleanClockwise } from "@turf/boolean-clockwise";
import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { lineIntersect } from "@turf/line-intersect";
import type { Result } from "../result.js";
import { FromParts, IsAreal, SamePosition, ToParts, WithGeometry } from "./geometry.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, DrawFeature, EditableGeometry, EditReason, FeatureId, Selection, SelectionItem } from "./types.js";

// Adding a drawn shape (pure; no map). Where it goes is decided by the rule below (AddShape), the same rule the
// map's drawing modes use. Drawn coordinates are rounded; repeated positions next to each other are dropped

/** What can be drawn: a point, a line, or a polygon with one ring (closed or not) */
export type DrawnGeometry = { type: "Point"; coordinates: Position } | { type: "LineString"; coordinates: Position[] } | { type: "Polygon"; coordinates: [Position[]] };

/** Where a drawn shape went: a new feature, a new part of a Multi*, or a new hole of a polygon */
export type AddPlacement = "feature" | "part" | "hole";

export type AddReason =
  | EditReason
  | "unsupported-geometry" // not a Point, LineString, or Polygon with one ring
  | "duplicate-id" // createId returned an id that is in use
  | "not-single-feature"; // it would be a new feature, but new features are not allowed (the value is a single shape)

export type AddOptions = {
  precision?: number;
  /**
   * The feature to add a part or a hole to (usually the one the selection is in). Without it, or when the shape does
   * not fit it, the shape becomes a new feature
   */
  target?: FeatureId;
  /** Whether a new feature may be made (default true). False when the value is a single Geometry / Feature */
  allowNewFeature?: boolean;
  /** The id of a new feature. Called only when one is made. Default crypto.randomUUID() */
  createId?: (geometry: EditableGeometry) => FeatureId;
};

export type AddResult = Result<{ value: DrawCollection; selection: Selection; placement: AddPlacement; featureId: FeatureId }, AddReason>;

function IsFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function IsPosition(p: unknown): p is Position {
  return Array.isArray(p) && p.length >= 2 && p.every(IsFiniteNumber);
}

/** Rounds and drops a position equal to the one before it (a double click places the same point twice) */
function Clean(positions: readonly Position[], precision: number): Position[] {
  const out: Position[] = [];
  for (const p of positions) {
    const q = RoundPosition(p, precision);
    if (out.length === 0 || !SamePosition(out[out.length - 1]!, q)) out.push(q);
  }
  return out;
}

/** A closed ring, turned counterclockwise (an outer ring) or clockwise (a hole), as RFC 7946 recommends */
function Orient(open: Position[], clockwise: boolean): Position[] {
  const ring = [...open, open[0]!.slice()];
  return booleanClockwise(ring) === clockwise ? ring : ring.reverse();
}

const Line = (coordinates: Position[]): LineString => ({ type: "LineString", coordinates });

/** The rings cross or touch (any common point) */
function Meet(a: Position[], b: Position[]): boolean {
  return lineIntersect(Line(a), Line(b)).features.length > 0;
}

/** Ring `a` is inside ring `b` (given they do not meet: one point of `a` decides) */
function InsideRing(a: Position[], b: Position[]): boolean {
  return booleanPointInPolygon(a[0]!, { type: "Polygon", coordinates: [b] });
}

/**
 * How a drawn ring relates to one polygon part (`[outer, ...holes]`):
 * - `hole`: inside the outer ring and outside its holes (and around none of them)
 * - `outside`: apart from the part (outside it, or inside one of its holes: an island)
 * - `conflict`: it meets a ring of the part, contains the part, or surrounds one of its holes
 */
function Relate(ring: Position[], part: Position[][]): "hole" | "outside" | "conflict" {
  if (part.some((r) => Meet(ring, r))) return "conflict";
  const [outer, ...holes] = part;
  if (!outer) return "conflict";
  if (!InsideRing(ring, outer)) return InsideRing(outer, ring) ? "conflict" : "outside";
  if (holes.some((h) => InsideRing(ring, h))) return "outside";
  return holes.some((h) => InsideRing(h, ring)) ? "conflict" : "hole";
}

/**
 * Adds a drawn shape to the value. Where it goes:
 * - a point to a target MultiPoint, a line to a target MultiLineString: a new part
 * - a polygon to a target Polygon / MultiPolygon: a hole, when it is inside a part and outside its holes (touching
 *   none of its rings); a new part of a MultiPolygon, when it is apart from every part (an island in a hole is apart)
 * - anything else: a new feature (`properties: {}`, id from `createId`)
 * Too few distinct positions (a line needs 2, a polygon 3) → `too-few-vertices`. Polygon rings are turned
 * counterclockwise (outer rings) or clockwise (holes). The drawn item becomes the selection: the new feature as a
 * whole, the new part, or the new hole's ring
 */
export function AddShape(value: DrawCollection, drawn: DrawnGeometry, options: AddOptions = {}): AddResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const type = (drawn as { type?: unknown } | null)?.type;
  const c = (drawn as { coordinates?: unknown }).coordinates;
  let positions: Position[];
  if (type === "Point") positions = [c as Position];
  else if (type === "LineString") positions = c as Position[];
  else if (type === "Polygon" && Array.isArray(c) && c.length === 1) positions = c[0] as Position[];
  else return { ok: false, reason: "unsupported-geometry", detail: { type } };
  if (!Array.isArray(positions) || !positions.every(IsPosition)) return { ok: false, reason: "invalid-number", detail: { coordinates: c } };

  let clean = Clean(positions, precision);
  if (type === "Polygon" && clean.length > 1 && SamePosition(clean[0]!, clean[clean.length - 1]!)) clean = clean.slice(0, -1);
  const min = type === "Point" ? 1 : type === "LineString" ? 2 : 3;
  if (clean.length < min) return { ok: false, reason: "too-few-vertices", detail: { min, remaining: clean.length } };

  const fi = options.target === undefined ? -1 : value.features.findIndex((f) => f.id === options.target);
  const target = fi < 0 ? undefined : value.features[fi]!;
  const g = target?.geometry;

  const replace = (f: DrawFeature, geometry: EditableGeometry, placement: AddPlacement, item: SelectionItem): AddResult => {
    const features = value.features.slice();
    features[fi] = WithGeometry(f, geometry);
    return { ok: true, value: { value: { ...value, features }, selection: [item], placement, featureId: f.id } };
  };

  if (target && g) {
    const id = target.id;
    if (type === "Point" && g.type === "MultiPoint") {
      return replace(target, { type: g.type, coordinates: [...g.coordinates, clean[0]!] }, "part", { kind: "part", featureId: id, path: [g.coordinates.length] });
    }
    if (type === "LineString" && g.type === "MultiLineString") {
      return replace(target, { type: g.type, coordinates: [...g.coordinates, clean] }, "part", { kind: "part", featureId: id, path: [g.coordinates.length] });
    }
    if (type === "Polygon" && IsAreal(g.type)) {
      const parts = ToParts(g);
      const relations = parts.map((part) => Relate([...clean, clean[0]!], part));
      const hole = relations.indexOf("hole");
      if (!relations.includes("conflict") && hole >= 0) {
        const rings = [...parts[hole]!, Orient(clean, true)];
        const next = parts.slice();
        next[hole] = rings;
        const path = g.type === "Polygon" ? [rings.length - 1] : [hole, rings.length - 1];
        return replace(target, FromParts(g.type, next), "hole", { kind: "ring", featureId: id, path });
      }
      if (g.type === "MultiPolygon" && relations.every((r) => r === "outside")) {
        return replace(target, { type: g.type, coordinates: [...g.coordinates, [Orient(clean, false)]] }, "part", { kind: "part", featureId: id, path: [g.coordinates.length] });
      }
    }
  }

  if (options.allowNewFeature === false) return { ok: false, reason: "not-single-feature", detail: { target: options.target } };
  const geometry: EditableGeometry =
    type === "Point" ? { type, coordinates: clean[0]! } : type === "LineString" ? { type, coordinates: clean } : { type: "Polygon", coordinates: [Orient(clean, false)] };
  const id = (options.createId ?? (() => crypto.randomUUID()))(geometry);
  if (!(typeof id === "string" || IsFiniteNumber(id))) throw new TypeError(`kazamap-draw: createId must return a string or a finite number: ${String(id)}`);
  if (value.features.some((f) => f.id === id)) return { ok: false, reason: "duplicate-id", detail: { id } };
  const feature: DrawFeature = { type: "Feature", id, properties: {}, geometry };
  return {
    ok: true,
    value: { value: { ...value, features: [...value.features, feature] }, selection: [{ kind: "feature", featureId: id, path: [] }], placement: "feature", featureId: id },
  };
}
