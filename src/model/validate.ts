import type { Position } from "geojson";
import { PartCrossings } from "./crossings.js";
import { IsAreal, IsClosedRing, ToParts } from "./geometry.js";
import type { DrawCollection, DrawFeature, FeatureId, Path } from "./types.js";

// Validity checks. They only report, and never change the shape.
// @turf/kinks compares every pair of segments (vertices squared): about 300ms at 10,000 vertices and seconds at 50,000, so it is not used.
// Self-intersections are found as the live check while dragging finds them (crossings.ts: segments whose boxes
// overlap, compared two at a time with @turf/line-intersect), so both give the same answer.
// line-intersect's sweepline over the whole part is not used: it misses touches on vertical edges (see crossings.ts)

export type IssueKind =
  | "ring-not-closed" // a ring's first and last positions differ
  | "too-few-vertices" // a line with fewer than 2 points, or a ring with fewer than 4 closed
  | "self-intersection" // a line crosses itself, or polygon rings cross (including rings of the same polygon)
  | "type-not-allowed"; // a feature of a type the draw's `geometryTypes` does not allow (path `[]`; not found by Validate)

/**
 * One finding. path is where it is:
 * ring-not-closed and too-few-vertices: a ring or line (Polygon `[ring]`, MultiPolygon `[part, ring]`, LineString `[]`, MultiLineString `[part]`);
 * self-intersection: a line or polygon part (LineString, Polygon `[]`; MultiLineString, MultiPolygon `[part]`). points are the crossings
 */
export type Issue = { kind: IssueKind; featureId: FeatureId; path: Path; points?: Position[] };

/** Validates one feature (so only the changed features are checked at the end of an operation) */
export function ValidateFeature(f: DrawFeature): Issue[] {
  const g = f.geometry;
  if (g.type === "Point" || g.type === "MultiPoint") return [];
  const issues: Issue[] = [];
  const multi = g.type === "MultiLineString" || g.type === "MultiPolygon";
  const areal = IsAreal(g.type);
  ToParts(g).forEach((rings, part) => {
    const partPath = multi ? [part] : [];
    let sound = true; // crossings are checked only when closing and vertex counts are fine
    rings.forEach((ring, r) => {
      const path = areal ? [...partPath, r] : partPath;
      if (areal && !IsClosedRing(ring)) {
        issues.push({ kind: "ring-not-closed", featureId: f.id, path });
        sound = false;
      }
      if (ring.length < (areal ? 4 : 2)) {
        issues.push({ kind: "too-few-vertices", featureId: f.id, path });
        sound = false;
      }
    });
    if (!sound) return;
    const { points } = PartCrossings(rings, areal);
    if (points.length > 0) issues.push({ kind: "self-intersection", featureId: f.id, path: partPath, points });
  });
  return issues;
}

/** Validates all features */
export function Validate(value: DrawCollection): Issue[] {
  return value.features.flatMap(ValidateFeature);
}

/** The part of a self-intersection issue (0 for a Polygon or a LineString) */
const PartOf = (issue: Issue) => issue.path[0] ?? 0;

/**
 * The self-intersections that `after` has in parts that had none in `before`, in the features that changed (that are
 * not the same objects). A new feature or part had none. Parts that crossed themselves already are left out, so a
 * shape that came in broken can be mended step by step. `validate` is ValidateFeature, or a cached one
 */
export function NewSelfIntersections(before: DrawCollection, after: DrawCollection, validate: (f: DrawFeature) => Issue[] = ValidateFeature): Issue[] {
  const prev = new Map(before.features.map((f) => [f.id, f]));
  const out: Issue[] = [];
  for (const f of after.features) {
    const old = prev.get(f.id);
    if (old === f) continue;
    const issues = validate(f).filter((i) => i.kind === "self-intersection");
    if (issues.length === 0) continue;
    const broken = new Set(old ? validate(old).flatMap((i) => (i.kind === "self-intersection" ? [PartOf(i)] : [])) : []);
    out.push(...issues.filter((i) => !broken.has(PartOf(i))));
  }
  return out;
}
