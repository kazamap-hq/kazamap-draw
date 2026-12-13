import type { Feature, MultiPolygon, Polygon, Position } from "geojson";
import { difference } from "@turf/difference";
import { union } from "@turf/union";
import type { Result } from "../result.js";
import { FromParts, IsClosedRing, SamePosition, ToParts, WithGeometry, type Parts } from "./geometry.js";
import { CheckClosed, IndexFeatures, ResolveItem } from "./path.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, EditReason, Selection, SelectionItem } from "./types.js";

// Combining polygons (pure; no map):
// - UnionPolygons: overlapping and touching polygons become one; polygons apart become parts of a MultiPolygon. A
//   polygon that is inside another one becomes a hole of it, and one inside that hole an island again (even-odd by
//   nesting: the union of the outermost ones, minus the union of those one level in, plus the next level, …)
// - SubtractPolygons: the first selected shape, minus all the others (Illustrator's "minus front")
// The work is done by @turf/union and @turf/difference (polyclip-ts), in longitude / latitude as they are (polyclip-ts
// is planar): the vertices that were there stay exactly where they were, and only crossings are new. polyclip-ts
// drops vertices on a straight run (the shape stays the same) and turns outer rings counterclockwise and holes
// clockwise (RFC 7946, as drawn polygons are). New positions are rounded to `precision`; a ring that rounding
// collapses is refused (`degenerate-result`), nothing is mended (no makeValid). A rounded crossing that makes a ring
// cross itself is not refused here: the validator reports it (and a draw refuses it, as for any operation)

export type PolygonsOptions = { precision?: number };

export type PolygonsReason =
  | EditReason
  | "too-few-polygons" // fewer than two polygons (parts) to combine, or nothing to subtract
  | "not-a-polygon" // an item is in a shape that is not a Polygon / MultiPolygon
  | "empty-result" // nothing is left (a shape subtracted by one covering it; two equal shapes, one a hole of the other)
  | "degenerate-result" // rounding the result leaves a ring with fewer than 3 distinct positions
  | "operation-failed"; // polyclip-ts threw (usually an input ring that crosses itself). `detail.message` is its message

export type PolygonsResult = Result<{ value: DrawCollection; selection: Selection }, PolygonsReason>;

/** A polygon to combine: a Polygon feature (part 0), or a part of a MultiPolygon */
type PartRef = { fi: number; part: number };

type Box = [number, number, number, number];

export const AsFeature = (rings: Position[][]): Feature<Polygon> => ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: rings } });
export const AsMulti = (parts: Parts): Feature<MultiPolygon> => ({ type: "Feature", properties: {}, geometry: { type: "MultiPolygon", coordinates: parts } });

function BoxOf(rings: Position[][]): Box {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of rings[0] ?? []) {
    b[0] = Math.min(b[0], p[0]!);
    b[1] = Math.min(b[1], p[1]!);
    b[2] = Math.max(b[2], p[0]!);
    b[3] = Math.max(b[3], p[1]!);
  }
  return b;
}

const BoxWithin = (a: Box, b: Box) => a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];

/**
 * The polygons (parts) the items are in, grouped by item, each once in the order it first appears. A whole
 * MultiPolygon is all its parts; a ring, a segment or a vertex picks the part it is in
 */
function PartsOf(value: DrawCollection, items: Selection): Result<PartRef[][], PolygonsReason> {
  const index = IndexFeatures(value);
  const seen = new Set<string>();
  const groups: PartRef[][] = [];
  for (const item of items as readonly SelectionItem[]) {
    const r = ResolveItem(value, index, item);
    if (!r.ok) return r;
    const fi = r.value.featureIndex;
    const g = value.features[fi]!.geometry;
    if (g.type !== "Polygon" && g.type !== "MultiPolygon") return { ok: false, reason: "not-a-polygon", detail: { featureId: item.featureId, type: g.type } };
    const parts = item.kind === "feature" && g.type === "MultiPolygon" ? g.coordinates.map((_, p) => p) : [r.value.part];
    const group: PartRef[] = [];
    for (const part of parts) {
      const key = `${fi}/${part}`;
      if (seen.has(key)) continue;
      seen.add(key);
      group.push({ fi, part });
    }
    if (group.length > 0) groups.push(group);
  }
  return { ok: true, value: groups };
}

/** The rings of each part, refused when one is not closed */
function RingsOf(value: DrawCollection, refs: PartRef[]): Result<Parts, PolygonsReason> {
  const out: Parts = [];
  for (const { fi, part } of refs) {
    const rings = ToParts(value.features[fi]!.geometry)[part]!;
    for (let ring = 0; ring < rings.length; ring++) {
      const closed = CheckClosed(value, fi, part, ring);
      if (!closed.ok) return closed;
    }
    out.push(rings);
  }
  return { ok: true, value: out };
}

/** Runs a polyclip-ts operation; what it throws becomes `operation-failed` */
export function Clip(run: () => Feature<Polygon | MultiPolygon> | null): Result<Parts, "operation-failed"> {
  try {
    const f = run();
    return { ok: true, value: f ? ToParts(f.geometry) : [] };
  } catch (e) {
    return { ok: false, reason: "operation-failed", detail: { message: e instanceof Error ? e.message : String(e) } };
  }
}

/** The union of polygons (one alone is left as it is) */
const Union = (polygons: Parts): Result<Parts, PolygonsReason> =>
  polygons.length < 2 ? { ok: true, value: polygons } : Clip(() => union({ type: "FeatureCollection", features: polygons.map(AsFeature) }));

const Subtract = (from: Parts, cut: Parts): Result<Parts, PolygonsReason> =>
  from.length === 0 || cut.length === 0 ? { ok: true, value: from } : Clip(() => difference({ type: "FeatureCollection", features: [AsMulti(from), AsMulti(cut)] }));

/** `a` is inside `b` (nothing of `a` is left when `b` is subtracted). Boxes first, as most pairs are not */
function Inside(a: Position[][], b: Position[][], boxes: [Box, Box]): Result<boolean, PolygonsReason> {
  if (!BoxWithin(boxes[0], boxes[1])) return { ok: true, value: false };
  const r = Subtract([a], [b]);
  return r.ok ? { ok: true, value: r.value.length === 0 } : r;
}

/** The even-odd union of the polygons (see the top of this file) */
function EvenOdd(polygons: Parts): Result<Parts, PolygonsReason> {
  const boxes = polygons.map(BoxOf);
  // How many of the others each one is inside (of two equal ones, the earlier is the outer one)
  const depth = polygons.map(() => 0);
  for (let i = 0; i < polygons.length; i++) {
    for (let j = 0; j < polygons.length; j++) {
      if (i === j) continue;
      const inside = Inside(polygons[i]!, polygons[j]!, [boxes[i]!, boxes[j]!]);
      if (!inside.ok) return inside;
      if (!inside.value) continue;
      if (j > i) {
        const back = Inside(polygons[j]!, polygons[i]!, [boxes[j]!, boxes[i]!]);
        if (!back.ok) return back;
        if (back.value) continue;
      }
      depth[i]!++;
    }
  }
  let acc: Parts = [];
  for (let level = 0; level <= Math.max(...depth); level++) {
    const at = polygons.filter((_, i) => depth[i] === level);
    if (at.length === 0) continue;
    const u = Union(at);
    if (!u.ok) return u;
    const next = level % 2 === 1 ? Subtract(acc, u.value) : acc.length === 0 ? u : Clip(() => union({ type: "FeatureCollection", features: [AsMulti(acc), AsMulti(u.value)] }));
    if (!next.ok) return next;
    acc = next.value;
  }
  return { ok: true, value: acc };
}

/** Rounds the new positions; consecutive positions that become the same are one. A ring left with fewer than 3 → refused */
export function Rounded(parts: Parts, precision: number): Result<Parts, "degenerate-result"> {
  const out: Parts = [];
  for (const [p, rings] of parts.entries()) {
    const next: Position[][] = [];
    for (const [r, ring] of rings.entries()) {
      const clean: Position[] = [];
      for (const position of ring) {
        const q = RoundPosition(position, precision);
        if (clean.length === 0 || !SamePosition(clean[clean.length - 1]!, q)) clean.push(q);
      }
      if (!IsClosedRing(clean)) clean.push(clean[0]!.slice());
      if (clean.length < 4) return { ok: false, reason: "degenerate-result", detail: { part: p, ring: r } };
      next.push(clean);
    }
    out.push(next);
  }
  return { ok: true, value: out };
}

/**
 * Puts the result in place of `keep` (all in one feature): at the place of its first part, the others of `keep`
 * removed; `drop` is removed from its features, and a feature left with no part goes. A Polygon whose result has
 * more than one part becomes a MultiPolygon; otherwise types stay. The result becomes the selection (the feature,
 * or its new parts when it has others); selected items of features not touched are kept
 */
function Place(value: DrawCollection, selection: Selection, keep: PartRef[], drop: PartRef[], result: Parts): PolygonsResult {
  const home = keep[0]!;
  const removed = new Map<number, Set<number>>();
  for (const { fi, part } of [...keep.slice(1), ...drop]) removed.set(fi, (removed.get(fi) ?? new Set<number>()).add(part));
  const features = value.features.slice();
  const gone = new Set<number>();
  const firstNew: number[] = [];
  let homeParts = 0;
  for (const fi of new Set([home.fi, ...removed.keys()])) {
    const f = value.features[fi]!;
    const parts = ToParts(f.geometry);
    const cut = removed.get(fi) ?? new Set<number>();
    if (fi !== home.fi && cut.size >= parts.length) {
      gone.add(fi);
      continue;
    }
    const next: Parts = [];
    parts.forEach((rings, p) => {
      if (fi === home.fi && p === home.part) {
        for (const r of result) {
          firstNew.push(next.length);
          next.push(r);
        }
      } else if (!cut.has(p)) next.push(rings);
    });
    if (fi === home.fi) homeParts = next.length;
    const type = f.geometry.type === "Polygon" && next.length > 1 ? "MultiPolygon" : f.geometry.type;
    features[fi] = WithGeometry(f, FromParts(type, next));
  }

  const homeFeature = features[home.fi]!;
  const touched = new Set([home.fi, ...removed.keys()].map((fi) => value.features[fi]!.id));
  const items: SelectionItem[] =
    homeParts > result.length ? firstNew.map((p) => ({ kind: "part", featureId: homeFeature.id, path: [p] })) : [{ kind: "feature", featureId: homeFeature.id, path: [] }];
  return {
    ok: true,
    value: {
      value: { ...value, features: features.filter((_, fi) => !gone.has(fi)) },
      selection: [...selection.filter((s) => !touched.has(s.featureId)), ...items],
    },
  };
}

function Finish(value: DrawCollection, selection: Selection, keep: PartRef[], drop: PartRef[], result: Result<Parts, PolygonsReason>, precision: number): PolygonsResult {
  if (!result.ok) return result;
  if (result.value.length === 0) return { ok: false, reason: "empty-result" };
  const rounded = Rounded(result.value, precision);
  return rounded.ok ? Place(value, selection, keep, drop, rounded.value) : rounded;
}

/**
 * Combines the polygons the items are in into one shape (see the rules at the top of this file). Items can be
 * shapes, parts, rings, segments or vertices; each picks the polygon (part) it is in, a whole MultiPolygon all its
 * parts. The first polygon (in the order of `items`) keeps its place: its feature (id, properties), at its part of a
 * MultiPolygon. The other polygons are removed from their features, and a feature left with none goes
 */
export function UnionPolygons(value: DrawCollection, selection: Selection, items: Selection, options: PolygonsOptions = {}): PolygonsResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const found = PartsOf(value, items);
  if (!found.ok) return found;
  const refs = found.value.flat();
  if (refs.length < 2) return { ok: false, reason: "too-few-polygons", detail: { count: refs.length } };
  const rings = RingsOf(value, refs);
  if (!rings.ok) return rings;
  return Finish(value, selection, refs, [], EvenOdd(rings.value), precision);
}

/**
 * Subtracts from the first selected shape all the other selected ones (see the top of this file). The first item
 * picks what is subtracted from: a whole shape (all its parts), or the polygon (part) a part, ring, segment or vertex
 * is in. The result takes its place (its feature's id and properties); the polygons subtracted are removed from
 * their features, and a feature left with none goes. A result that splits a Polygon makes it a MultiPolygon
 */
export function SubtractPolygons(value: DrawCollection, selection: Selection, items: Selection, options: PolygonsOptions = {}): PolygonsResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const found = PartsOf(value, items);
  if (!found.ok) return found;
  const [keep = [], ...rest] = found.value;
  const drop = rest.flat();
  if (drop.length === 0) return { ok: false, reason: "too-few-polygons", detail: { count: keep.length } };
  const from = RingsOf(value, keep);
  if (!from.ok) return from;
  const cut = RingsOf(value, drop);
  if (!cut.ok) return cut;
  return Finish(value, selection, keep, drop, Subtract(from.value, cut.value), precision);
}

/** For each item, the polygons (parts) it is in, as keys; null when an item is not in a polygon */
function PartKeys(value: DrawCollection, items: Selection): string[][] | null {
  const features = new Map(value.features.map((f) => [f.id, f]));
  const groups: string[][] = [];
  for (const item of items) {
    const g = features.get(item.featureId)?.geometry;
    if (g?.type !== "Polygon" && g?.type !== "MultiPolygon") return null;
    const key = `${typeof item.featureId}:${String(item.featureId)}/`;
    if (g.type === "Polygon") groups.push([key]);
    else if (item.kind === "feature") groups.push(g.coordinates.map((_, p) => key + p));
    else groups.push([key + (item.path[0] ?? 0)]);
  }
  return groups;
}

/**
 * Whether UnionPolygons would have polygons to combine for these items: they are all in Polygon / MultiPolygon
 * features and pick two polygons (parts) or more. Assumes the items are valid for the value (as a draw's selection is)
 */
export function CanUnionPolygons(value: DrawCollection, items: Selection): boolean {
  const groups = PartKeys(value, items);
  return groups !== null && new Set(groups.flat()).size >= 2;
}

/**
 * Whether SubtractPolygons would have something to subtract for these items: they are all in Polygon / MultiPolygon
 * features, and some polygon (part) is picked by an item after the first and not by the first one
 */
export function CanSubtractPolygons(value: DrawCollection, items: Selection): boolean {
  const groups = PartKeys(value, items);
  if (!groups || groups.length === 0) return false;
  const first = new Set(groups[0]);
  return groups.slice(1).some((g) => g.some((k) => !first.has(k)));
}
