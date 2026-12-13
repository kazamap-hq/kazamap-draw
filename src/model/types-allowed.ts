import type { Result } from "../result.js";
import { FromParts, ToParts, WithGeometry } from "./geometry.js";
import type { DrawCollection, EditableType, FeatureId, Selection } from "./types.js";

// The geometry types a value may hold (a draw's `geometryTypes`: the types of a database column, for one). Only what an
// operation makes is held to them: a feature it made, or one whose type it changed. A feature that came in with
// another type is left as it is (the draw reports it in `issues`), as a shape that came in broken is (no shape is changed behind the caller's back)

/** The Multi* of each single type */
const MULTI: Partial<Record<EditableType, EditableType>> = { Point: "MultiPoint", LineString: "MultiLineString", Polygon: "MultiPolygon" };

/** The type that holds the parts of a type: itself, or its Multi* when only that is allowed (null: neither) */
export function AllowedTypeOf(type: EditableType, allowed: ReadonlySet<EditableType> | null): EditableType | null {
  if (!allowed || allowed.has(type)) return type;
  const multi = MULTI[type];
  return multi && allowed.has(multi) ? multi : null;
}

/** A shape of this type (or its Multi*) can be in the value: `Point` for `point` mode, and so on */
export const CanHold = (type: EditableType, allowed: ReadonlySet<EditableType> | null) => AllowedTypeOf(type, allowed) !== null;

/**
 * Holds what an operation made (`after`, from `before`) to the allowed types (null: any): each feature it made, or
 * whose type it changed, keeps a type that is allowed; a single type (Point, LineString, Polygon) where only its Multi*
 * is allowed becomes that Multi* with one part, as PostGIS' ST_Multi does (the selection follows: its paths get the
 * part 0). Any other type → `type-not-allowed` (`detail`: the feature and the type it would have had). Features it did
 * not make or change the type of are left as they are, whatever their type
 */
export function FitTypes(
  before: DrawCollection,
  after: { value: DrawCollection; selection: Selection },
  allowed: ReadonlySet<EditableType> | null,
): Result<{ value: DrawCollection; selection: Selection }, "type-not-allowed"> {
  if (!allowed) return { ok: true, value: after };
  const types = new Map(before.features.map((f) => [f.id, f.geometry.type]));
  const wrapped = new Set<FeatureId>();
  let features = after.value.features;
  for (const [fi, f] of after.value.features.entries()) {
    const type = f.geometry.type;
    if (types.get(f.id) === type || allowed.has(type)) continue;
    const to = AllowedTypeOf(type, allowed);
    if (!to) return { ok: false, reason: "type-not-allowed", detail: { featureId: f.id, type } };
    if (features === after.value.features) features = features.slice();
    features[fi] = WithGeometry(f, FromParts(to, ToParts(f.geometry)));
    wrapped.add(f.id);
  }
  if (wrapped.size === 0) return { ok: true, value: after };
  // In a single type turned Multi*, an address gets the part in front (a whole feature has none)
  const selection = after.selection.map((s) => (wrapped.has(s.featureId) && s.kind !== "feature" ? { ...s, path: [0, ...s.path] } : s));
  return { ok: true, value: { value: { ...after.value, features }, selection } };
}
