import type { Feature, FeatureCollection, Geometry, Position } from "geojson";
import type { Result } from "../result.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, DrawFeature, EditableGeometry, EditableType, FeatureId } from "./types.js";

// Shapes on input and output. Inside, everything is a FeatureCollection with ids

export type GeoJsonInput = Geometry | Feature | FeatureCollection;

/** The form of the input. Kept so the output can be returned in the same form */
export type InputShape =
  | { type: "Geometry" } // returned wrapped in a Feature (a geometry cannot carry an id)
  | { type: "Feature"; assignedId: boolean } // assignedId: a temporary id was assigned inside (removed on output)
  | { type: "FeatureCollection" };

export type InputReason =
  | "not-geojson" // type is not a GeoJSON one
  | "unsupported-geometry" // GeometryCollection, or geometry is null
  | "invalid-coordinates" // coordinate nesting does not fit the type, or not finite numbers
  | "missing-id" // a FeatureCollection feature has no id (AssignIds can assign them)
  | "duplicate-id"; // FeatureCollection feature ids are duplicated

/** Temporary id assigned inside when a single Geometry or Feature is given */
export const SINGLE_FEATURE_ID = "kzd:single";

/** Nesting depth of coordinates (a position is 0) */
const DEPTH: Record<EditableType, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
};

function IsPosition(p: unknown): p is Position {
  return Array.isArray(p) && p.length >= 2 && p.every((v) => typeof v === "number" && Number.isFinite(v));
}

/** Makes a rounded copy while checking the nesting. null if it does not fit */
function RoundNested(c: unknown, depth: number, precision: number): unknown {
  if (depth === 0) return IsPosition(c) ? RoundPosition(c, precision) : null;
  if (!Array.isArray(c)) return null;
  const out: unknown[] = [];
  for (const x of c) {
    const r = RoundNested(x, depth - 1, precision);
    if (r === null) return null;
    out.push(r);
  }
  return out;
}

function CheckGeometry(g: unknown, precision: number, where: unknown): Result<EditableGeometry, InputReason> {
  const type = (g as { type?: unknown } | null)?.type;
  if (g === null || typeof g !== "object") return { ok: false, reason: "unsupported-geometry", detail: { where, type: null } };
  if (typeof type !== "string" || !(type in DEPTH)) {
    return { ok: false, reason: "unsupported-geometry", detail: { where, type } };
  }
  const coordinates = RoundNested((g as { coordinates?: unknown }).coordinates, DEPTH[type as EditableType], precision);
  if (coordinates === null) return { ok: false, reason: "invalid-coordinates", detail: { where, type } };
  return { ok: true, value: { ...(g as EditableGeometry), coordinates } as EditableGeometry };
}

function IsFeatureId(id: unknown): id is FeatureId {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

/**
 * Turns the caller's GeoJSON into the inside form (a FeatureCollection with ids). Coordinates are a rounded copy (the input is not changed).
 * Returns a reason for what it does not accept. Ring closing, vertex counts and self-intersections are not refused here (Validate reports them)
 */
export function ToCollection(input: GeoJsonInput, options: { precision?: number } = {}): Result<{ value: DrawCollection; shape: InputShape }, InputReason> {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const type = (input as { type?: unknown } | null)?.type;

  if (type === "FeatureCollection") {
    const features = (input as FeatureCollection).features;
    if (!Array.isArray(features)) return { ok: false, reason: "not-geojson", detail: { why: "features is not an array" } };
    const missing: number[] = [];
    const seen = new Set<FeatureId>();
    const duplicates: FeatureId[] = [];
    const out: DrawFeature[] = [];
    for (const [i, f] of features.entries()) {
      if ((f as { type?: unknown } | null)?.type !== "Feature") return { ok: false, reason: "not-geojson", detail: { index: i, why: "not a Feature" } };
      if (!IsFeatureId(f.id)) missing.push(i);
      else if (seen.has(f.id)) duplicates.push(f.id);
      else seen.add(f.id);
      const g = CheckGeometry(f.geometry, precision, { index: i, id: f.id });
      if (!g.ok) return g;
      out.push({ ...f, geometry: g.value } as DrawFeature);
    }
    if (missing.length > 0) return { ok: false, reason: "missing-id", detail: { indices: missing } };
    if (duplicates.length > 0) return { ok: false, reason: "duplicate-id", detail: { ids: duplicates } };
    return { ok: true, value: { value: { ...(input as FeatureCollection), features: out } as DrawCollection, shape: { type: "FeatureCollection" } } };
  }

  if (type === "Feature") {
    const f = input as Feature;
    const g = CheckGeometry(f.geometry, precision, { id: f.id });
    if (!g.ok) return g;
    const assignedId = !IsFeatureId(f.id);
    const feature = { ...f, id: assignedId ? SINGLE_FEATURE_ID : f.id, geometry: g.value } as DrawFeature;
    return { ok: true, value: { value: { type: "FeatureCollection", features: [feature] }, shape: { type: "Feature", assignedId } } };
  }

  if (typeof type === "string" && (type in DEPTH || type === "GeometryCollection")) {
    const g = CheckGeometry(input, precision, null);
    if (!g.ok) return g;
    const feature: DrawFeature = { type: "Feature", id: SINGLE_FEATURE_ID, properties: {}, geometry: g.value };
    return { ok: true, value: { value: { type: "FeatureCollection", features: [feature] }, shape: { type: "Geometry" } } };
  }

  return { ok: false, reason: "not-geojson", detail: { type } };
}

/**
 * Returns the inside form in the same form as the input.
 * If a Geometry or Feature was given and there is no longer exactly one feature, returns a reason instead of silently changing the form
 */
export function FromCollection(fc: DrawCollection, shape: InputShape): Result<GeoJsonInput, "not-single-feature"> {
  if (shape.type === "FeatureCollection") return { ok: true, value: fc };
  if (fc.features.length !== 1) return { ok: false, reason: "not-single-feature", detail: { count: fc.features.length } };
  const { id, ...rest } = fc.features[0]!;
  if (shape.type === "Geometry") return { ok: true, value: { type: "Feature", properties: {}, geometry: rest.geometry } };
  return { ok: true, value: shape.assignedId ? rest : { ...rest, id } };
}

/**
 * Helper that returns a copy with ids assigned to features without one (the caller calls it; ToCollection never assigns ids on its own).
 * Defaults to crypto.randomUUID(). Existing ids are not changed
 */
export function AssignIds<T extends FeatureCollection>(fc: T, createId: () => FeatureId = () => crypto.randomUUID()): T {
  return { ...fc, features: fc.features.map((f) => (IsFeatureId(f.id) ? f : { ...f, id: createId() })) };
}
