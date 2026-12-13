import type { Position } from "geojson";
import type { Result } from "../result.js";
import { FromParts, IsAreal, ToParts, VertexCount, WithGeometry, type Parts } from "./geometry.js";
import { CheckClosed, ExternalPath, IndexFeatures, ResolveItem, type FeatureIndex, type ResolvedItem } from "./path.js";
import { CheckPrecision, DEFAULT_PRECISION, Round, RoundPosition } from "./precision.js";
import type { DrawCollection, DrawFeature, EditReason, Selection, SelectionItem, VertexRef } from "./types.js";

// Edit operations (pure functions; no map).
// - the input is not changed; a new FeatureCollection is returned with only the changed features and rings copied (unchanged features are the same objects)
// - only coordinates an operation makes are rounded (everything was rounded on input, so it all stays rounded)
// - polygon rings always stay closed (first and last positions). A ring that is not closed is not edited (ring-not-closed)

export type EditOptions = { precision?: number };
export type EditResult = Result<{ value: DrawCollection; selection: Selection }, EditReason>;

type Fail = { ok: false; reason: EditReason; detail?: unknown };

export const RingKey = (fi: number, part: number, ring: number) => `${fi}/${part}/${ring}`;

/** Turns the selection into the inside form. Returns a reason if any item does not fit */
function ResolveAll(fc: DrawCollection, index: FeatureIndex, items: readonly SelectionItem[]): Result<ResolvedItem[], EditReason> {
  const out: ResolvedItem[] = [];
  for (const item of items) {
    const r = ResolveItem(fc, index, item);
    if (!r.ok) return r;
    out.push(r.value);
  }
  return { ok: true, value: out };
}

/** Rebuilds a feature, copying only the changed rings */
function ReplaceRings(fc: DrawCollection, changes: Map<number, Map<string, { part: number; ring: number; coords: Position[] }>>): DrawCollection {
  const features = fc.features.slice();
  for (const [fi, rings] of changes) {
    const f = fc.features[fi]!;
    const parts = ToParts(f.geometry);
    const next: Parts = parts.slice();
    for (const { part, ring, coords } of rings.values()) {
      if (next[part] === parts[part]) next[part] = parts[part]!.slice();
      next[part]![ring] = coords;
    }
    features[fi] = WithGeometry(f, FromParts(f.geometry.type, next));
  }
  return { ...fc, features };
}

function IsFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Which vertices of a ring move: some (by index; the closing point goes with 0) or all of them */
export type MoveTarget = { fi: number; part: number; ring: number; indices: Set<number> | "all" };

/**
 * The vertices that moving the selection moves, by ring (`RingKey`): a vertex itself, both ends of a segment, every
 * vertex of a ring / part / feature (each vertex once). Also what snapping leaves out while they move
 */
export function MovingVertices(value: DrawCollection, selection: Selection): Result<Map<string, MoveTarget>, EditReason> {
  const resolved = ResolveAll(value, IndexFeatures(value), selection);
  if (!resolved.ok) return resolved;
  const targets = new Map<string, MoveTarget>();
  const AddRing = (fi: number, part: number, ring: number, i?: number) => {
    const key = RingKey(fi, part, ring);
    const t = targets.get(key) ?? { fi, part, ring, indices: new Set<number>() };
    targets.set(key, t);
    if (i === undefined) t.indices = "all";
    else if (t.indices !== "all") t.indices.add(i);
  };
  for (const r of resolved.value) {
    const g = value.features[r.featureIndex]!.geometry;
    const parts = ToParts(g);
    if (r.kind === "feature") parts.forEach((rings, p) => rings.forEach((_, q) => AddRing(r.featureIndex, p, q)));
    else if (r.kind === "part") parts[r.part]!.forEach((_, q) => AddRing(r.featureIndex, r.part, q));
    else if (r.kind === "ring") AddRing(r.featureIndex, r.part, r.ring);
    else {
      AddRing(r.featureIndex, r.part, r.ring, r.index);
      if (r.kind === "segment") {
        const count = VertexCount(g.type, parts[r.part]![r.ring]!);
        AddRing(r.featureIndex, r.part, r.ring, IsAreal(g.type) ? (r.index + 1) % count : r.index + 1);
      }
    }
  }
  return { ok: true, value: targets };
}

/**
 * Moves what is selected by delta (longitude and latitude difference).
 * A vertex moves itself, a segment both ends, a ring / part / feature every vertex under it (each vertex once).
 * The selection does not change
 */
export function Move(value: DrawCollection, selection: Selection, delta: readonly [number, number], options: EditOptions = {}): EditResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  if (!IsFiniteNumber(delta[0]) || !IsFiniteNumber(delta[1])) return { ok: false, reason: "invalid-number", detail: { delta } };
  const moving = MovingVertices(value, selection);
  if (!moving.ok) return moving;
  const targets = moving.value;

  const [dx, dy] = delta;
  const Shift = (p: Position): Position => {
    const q = p.slice();
    q[0] = Round(p[0]! + dx, precision);
    q[1] = Round(p[1]! + dy, precision);
    return q;
  };
  const changes = new Map<number, Map<string, { part: number; ring: number; coords: Position[] }>>();
  for (const [key, { fi, part, ring, indices }] of targets) {
    const closed = CheckClosed(value, fi, part, ring);
    if (!closed.ok) return closed;
    const g = value.features[fi]!.geometry;
    const src = ToParts(g)[part]![ring]!;
    let coords: Position[];
    if (indices === "all") coords = src.map(Shift);
    else {
      coords = src.slice();
      for (const i of indices) coords[i] = Shift(src[i]!);
      if (IsAreal(g.type) && indices.has(0)) coords[coords.length - 1] = coords[0]!.slice();
    }
    if (!changes.has(fi)) changes.set(fi, new Map());
    changes.get(fi)!.set(key, { part, ring, coords });
  }
  return { ok: true, value: { value: ReplaceRings(value, changes), selection } };
}

/** Remaps the vertex and segment paths in the selection for the given feature (others stay; dropped if fn returns null) */
function RemapSelection(
  value: DrawCollection,
  index: FeatureIndex,
  selection: Selection,
  featureIndex: number,
  fn: (r: ResolvedItem) => ResolvedItem[] | null | undefined, // undefined: leave as is
): SelectionItem[] {
  const f = value.features[featureIndex]!;
  const out: SelectionItem[] = [];
  for (const item of selection) {
    if (item.featureId !== f.id) {
      out.push(item);
      continue;
    }
    const r = ResolveItem(value, index, item);
    const mapped = r.ok ? fn(r.value) : undefined; // selection items that do not fit the current shape are left as they are, without judging
    if (mapped === undefined) out.push(item);
    else if (mapped !== null) {
      for (const m of mapped) out.push({ kind: m.kind, featureId: f.id, path: PathOf(f, m) });
    }
  }
  return out;
}

function PathOf(f: DrawFeature, r: ResolvedItem): number[] {
  const type = f.geometry.type;
  if (r.kind === "vertex" || r.kind === "segment") return ExternalPath(type, [r.part, r.ring, r.index]);
  if (r.kind === "part") return [r.part];
  if (r.kind === "ring") return type === "Polygon" ? [r.ring] : [r.part, r.ring];
  return [];
}

/**
 * Adds a vertex on a segment. segment is the path of the segment's start, position is where to add it (rounded).
 * Selection paths are remapped (a segment split by the new vertex becomes the two segments around it). Returns the new vertex's path as vertex
 */
export function InsertVertex(
  value: DrawCollection,
  selection: Selection,
  segment: VertexRef,
  position: Position,
  options: EditOptions = {},
): Result<{ value: DrawCollection; selection: Selection; vertex: VertexRef }, EditReason> {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  if (!Array.isArray(position) || position.length < 2 || !position.every(IsFiniteNumber)) {
    return { ok: false, reason: "invalid-number", detail: { position } };
  }
  const index = IndexFeatures(value);
  const r = ResolveItem(value, index, { kind: "segment", ...segment });
  if (!r.ok) return r;
  const { featureIndex: fi, part, ring, index: i } = r.value;
  const closed = CheckClosed(value, fi, part, ring);
  if (!closed.ok) return closed;

  const f = value.features[fi]!;
  const src = ToParts(f.geometry)[part]![ring]!;
  const k = i + 1; // index of the added vertex (on a ring's last segment it still goes before the closing position)
  const coords = [...src.slice(0, k), RoundPosition(position, precision), ...src.slice(k)];
  const next = ReplaceRings(value, new Map([[fi, new Map([[RingKey(fi, part, ring), { part, ring, coords }]])]]));

  const nextSelection = RemapSelection(value, index, selection, fi, (s) => {
    if ((s.kind !== "vertex" && s.kind !== "segment") || s.part !== part || s.ring !== ring) return undefined;
    if (s.kind === "segment" && s.index === i) return [s, { ...s, index: k }];
    return s.index >= k ? [{ ...s, index: s.index + 1 }] : undefined;
  });
  return {
    ok: true,
    value: { value: next, selection: nextSelection, vertex: { featureId: f.id, path: ExternalPath(f.geometry.type, [part, ring, k]) } },
  };
}

/**
 * Deletes vertices. Refuses if it would drop below the minimum vertex count (2 for a line, 4 closed for a ring, 1 for a Point, 1 point for a MultiPoint); deleting a whole ring or part is a separate operation.
 * A MultiPoint vertex is also a part, so parts are removed. Deleted vertices and segments touching them leave the selection, and the remaining paths are remapped
 */
export function DeleteVertices(value: DrawCollection, selection: Selection, vertices: readonly VertexRef[]): EditResult {
  const index = IndexFeatures(value);
  const resolved = ResolveAll(
    value,
    index,
    vertices.map((v) => ({ kind: "vertex" as const, ...v })),
  );
  if (!resolved.ok) return resolved;

  // indexes to delete per ring (for MultiPoint, parts to delete per feature)
  const groups = new Map<string, { fi: number; part: number; ring: number; indices: Set<number> }>();
  for (const r of resolved.value) {
    const multiPoint = value.features[r.featureIndex]!.geometry.type === "MultiPoint";
    const key = multiPoint ? `${r.featureIndex}` : RingKey(r.featureIndex, r.part, r.ring);
    const g = groups.get(key) ?? { fi: r.featureIndex, part: r.part, ring: r.ring, indices: new Set<number>() };
    groups.set(key, g);
    g.indices.add(multiPoint ? r.part : r.index);
  }

  let next = value;
  let nextSelection: Selection = selection;
  const ringChanges = new Map<number, Map<string, { part: number; ring: number; coords: Position[] }>>();
  const Shifted = (indices: Set<number>, j: number) => j - [...indices].filter((d) => d < j).length;

  for (const [key, { fi, part, ring, indices }] of groups) {
    const f = value.features[fi]!;
    const type = f.geometry.type;
    const fail = (min: number, remaining: number): Fail => ({
      ok: false,
      reason: "too-few-vertices",
      detail: { featureId: f.id, path: ExternalPath(type, [part, ring, 0]).slice(0, -1), min, remaining },
    });

    if (type === "Point") return fail(1, 0);
    if (type === "MultiPoint") {
      const remaining = f.geometry.coordinates.length - indices.size;
      if (remaining < 1) return fail(1, remaining);
      const geometry = { type, coordinates: f.geometry.coordinates.filter((_, p) => !indices.has(p)) };
      const features = next.features.slice();
      features[fi] = WithGeometry(f, geometry);
      next = { ...next, features };
      nextSelection = RemapSelection(value, index, nextSelection, fi, (s) => {
        if (s.kind !== "vertex" && s.kind !== "part") return undefined;
        return indices.has(s.part) ? null : [{ ...s, part: Shifted(indices, s.part) }];
      });
      continue;
    }

    const closed = CheckClosed(value, fi, part, ring);
    if (!closed.ok) return closed;
    const src = ToParts(f.geometry)[part]![ring]!;
    const count = VertexCount(type, src);
    const areal = IsAreal(type);
    const min = areal ? 3 : 2;
    if (count - indices.size < min) return fail(areal ? 4 : 2, areal ? count - indices.size + 1 : count - indices.size);
    const kept = src.slice(0, count).filter((_, j) => !indices.has(j));
    const coords = areal ? [...kept, kept[0]!.slice()] : kept; // keeps the ring closed even when 0 is deleted
    if (!ringChanges.has(fi)) ringChanges.set(fi, new Map());
    ringChanges.get(fi)!.set(key, { part, ring, coords });

    nextSelection = RemapSelection(value, index, nextSelection, fi, (s) => {
      if ((s.kind !== "vertex" && s.kind !== "segment") || s.part !== part || s.ring !== ring) return undefined;
      const end = s.kind === "segment" ? (areal ? (s.index + 1) % count : s.index + 1) : s.index;
      if (indices.has(s.index) || indices.has(end)) return null;
      return [{ ...s, index: Shifted(indices, s.index) }];
    });
  }
  // replacing rings for everything but MultiPoint (different features from the MultiPoint replacements, so the order does not matter)
  if (ringChanges.size > 0) {
    const replaced = ReplaceRings(value, ringChanges);
    next = { ...next, features: next.features.map((f, i) => (ringChanges.has(i) ? replaced.features[i]! : f)) };
  }
  return { ok: true, value: { value: next, selection: nextSelection } };
}

export type DeleteItemsReason = EditReason | "not-single-feature";
export type DeleteItemsOptions = {
  /** Whether whole features may be removed (default true). False when the value is a single Geometry / Feature */
  allowRemoveFeature?: boolean;
};

/**
 * Deletes selected features, parts and rings (items of other kinds are ignored). A hole goes away from its polygon;
 * an outer ring takes its polygon with it (the part of a MultiPolygon, or the whole Polygon); a Multi* whose parts all
 * go is removed as a whole. Removing a feature while `allowRemoveFeature` is false → `not-single-feature`.
 * The selection keeps only the items of the features left untouched. `removedFeatures`: the number of features changed
 */
export function DeleteItems(
  value: DrawCollection,
  selection: Selection,
  items: Selection,
  options: DeleteItemsOptions = {},
): Result<{ value: DrawCollection; selection: Selection; removedFeatures: boolean }, DeleteItemsReason> {
  const index = IndexFeatures(value);
  const resolved = ResolveAll(
    value,
    index,
    items.filter((s) => s.kind === "feature" || s.kind === "part" || s.kind === "ring"),
  );
  if (!resolved.ok) return resolved;

  // Per feature: removed as a whole, or the parts and the rings (per part) to remove
  const plans = new Map<number, { whole: boolean; parts: Set<number>; rings: Map<number, Set<number>> }>();
  for (const r of resolved.value) {
    const plan = plans.get(r.featureIndex) ?? { whole: false, parts: new Set<number>(), rings: new Map<number, Set<number>>() };
    plans.set(r.featureIndex, plan);
    const type = value.features[r.featureIndex]!.geometry.type;
    if (r.kind === "feature" || (r.kind === "ring" && r.ring === 0 && type === "Polygon")) plan.whole = true;
    else if (r.kind === "part" || r.ring === 0) plan.parts.add(r.part);
    else plan.rings.set(r.part, (plan.rings.get(r.part) ?? new Set<number>()).add(r.ring));
  }

  const removed = new Set<number>();
  const features = value.features.slice();
  for (const [fi, plan] of plans) {
    const f = value.features[fi]!;
    const parts = ToParts(f.geometry);
    if (plan.whole || plan.parts.size >= parts.length) {
      removed.add(fi);
      continue;
    }
    const next: Parts = [];
    parts.forEach((rings, p) => {
      if (plan.parts.has(p)) return;
      const holes = plan.rings.get(p);
      next.push(holes ? rings.filter((_, q) => !holes.has(q)) : rings);
    });
    features[fi] = WithGeometry(f, FromParts(f.geometry.type, next));
  }
  if (removed.size > 0 && options.allowRemoveFeature === false) {
    return { ok: false, reason: "not-single-feature", detail: { featureIds: [...removed].map((fi) => value.features[fi]!.id) } };
  }
  const touched = new Set([...plans.keys()].map((fi) => value.features[fi]!.id));
  return {
    ok: true,
    value: {
      value: { ...value, features: features.filter((_, fi) => !removed.has(fi)) },
      selection: selection.filter((s) => !touched.has(s.featureId)),
      removedFeatures: removed.size > 0,
    },
  };
}
