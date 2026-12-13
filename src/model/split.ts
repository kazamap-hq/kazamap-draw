import Flatbush from "flatbush";
import type { LineString, MultiLineString, MultiPolygon, Polygon, Position } from "geojson";
import { area } from "@turf/area";
import { booleanPointInPolygon } from "@turf/boolean-point-in-polygon";
import { difference } from "@turf/difference";
import { intersect } from "@turf/intersect";
import { lineIntersect } from "@turf/line-intersect";
import { lineSplit } from "@turf/line-split";
import type { Result } from "../result.js";
import { PartCrossings } from "./crossings.js";
import { FromParts, IsAreal, IsMulti, SamePosition, ToParts, WithGeometry, type Parts } from "./geometry.js";
import { CheckClosed, IndexFeatures, ResolveItem } from "./path.js";
import { AsFeature, AsMulti, Clip, Rounded } from "./polygons.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, DrawFeature, EditableGeometry, EditReason, FeatureId, Selection, SelectionItem } from "./types.js";

// Splitting lines and polygons (pure; no map):
// - a line is cut where a blade (a line or a polygon) crosses or touches it (@turf/line-split)
// - a polygon is cut by a line across it, and by a polygon into what is inside it and what is outside (@turf/intersect
//   and @turf/difference, polyclip-ts as for combining). turf has no polygon split by a line: the blade is drawn on
//   from both ends, straight along longitude or latitude, to the edge of a box around both, and the box's edge closes
//   one side of the blade into a polygon; the shape inside it and the shape outside it are the two sides. A way out that
//   meets the shape is not taken (it would cut where the blade does not), and when every way out of an end meets it
//   (the end is inside the shape, in one of its holes, or closed in by it), the split is refused: a blade is never
//   drawn on through the shape. Only meeting it within one unit of `precision` of the end does not count: an end
//   snapped onto an edge lands a hair inside or outside it (floating point), and is taken as on it. (A buffer around
//   the blade is not used: it would change the shape of the cut)
// - holes and the parts of a Multi* are cut as they are; parts no blade crosses are left as they are
// Splitting gives the pieces of each part cut (SplitShapes, always an array); placing them in the value is a separate
// step (PlaceSplit: as parts of the same feature, or as features of their own). In longitude / latitude as they are,
// rounded to `precision`, rings oriented as polyclip-ts gives them, as for combining

export type SplitOptions = { precision?: number };

/** What cuts: a line (its parts each cut on their own, one after the other) or a polygon */
export type SplitBlade = LineString | MultiLineString | Polygon | MultiPolygon;

export type SplitReason =
  | EditReason
  | "not-splittable" // an item is in a shape that is not a line or a polygon (points are not cut)
  | "no-blade" // nothing to cut with
  | "invalid-blade" // a blade that is not a line or a polygon, with numbers that are not finite, or a line of fewer than 2 positions
  | "blade-crosses-itself" // a line blade crosses itself
  | "blade-end-enclosed" // a line blade ends inside a polygon it would cut, in one of its holes, or closed in by it
  | "not-crossed" // no blade cuts any of the shapes
  | "degenerate-result" // rounding leaves a piece with too few distinct positions
  | "operation-failed"; // polyclip-ts or line-split threw. `detail.message` is its message

/**
 * The pieces one part was cut into: of a line from its start, of a polygon from the largest. `part` is the index of
 * the part in its feature (0 for a LineString / Polygon)
 */
export type SplitCut = { featureId: FeatureId; part: number; pieces: (LineString | Polygon)[] };

export type SplitResult = Result<SplitCut[], SplitReason>;

/** A part to cut: a line (its coordinates) or a polygon (its rings) */
type Target = { fi: number; part: number };

type Box = [number, number, number, number];

const Segment = (a: Position, b: Position): LineString => ({ type: "LineString", coordinates: [a, b] });

function BoxOfPositions(positions: readonly Position[], b: Box = [Infinity, Infinity, -Infinity, -Infinity]): Box {
  for (const p of positions) {
    b[0] = Math.min(b[0], p[0]!);
    b[1] = Math.min(b[1], p[1]!);
    b[2] = Math.max(b[2], p[0]!);
    b[3] = Math.max(b[3], p[1]!);
  }
  return b;
}

/** Boxes that may meet (only boxes surely apart are not: a NaN that got in is left to the operation to report) */
const BoxesMeet = (a: Box, b: Box) => !(a[0] > b[2] || b[0] > a[2] || a[1] > b[3] || b[1] > a[3]);

function IsPosition(p: unknown): p is Position {
  return Array.isArray(p) && p.length >= 2 && p.every((v) => typeof v === "number" && Number.isFinite(v));
}

/** A thrown error as `operation-failed` */
function Failed(e: unknown): { ok: false; reason: "operation-failed"; detail: { message: string } } {
  return { ok: false, reason: "operation-failed", detail: { message: e instanceof Error ? e.message : String(e) } };
}

/**
 * The segments of some rings or lines, to find where a segment meets them: two segments at a time whose boxes
 * overlap, with @turf/line-intersect (its sweepline over whole lines misses touches on vertical edges; see
 * crossings.ts, and the ways out of a blade are vertical or horizontal)
 */
class Segments {
  private readonly ends: [Position, Position][] = [];
  private readonly index: Flatbush | null;

  constructor(lines: readonly Position[][]) {
    for (const line of lines) for (let i = 0; i + 1 < line.length; i++) this.ends.push([line[i]!, line[i + 1]!]);
    if (this.ends.length === 0) {
      this.index = null;
      return;
    }
    this.index = new Flatbush(this.ends.length);
    for (const [a, b] of this.ends) this.index.add(...BoxOfPositions([a, b]));
    this.index.finish();
  }

  /** Whether the segment a–b meets any of them farther than `near` (degrees, along each axis) from `a` */
  meetsBeyond(a: Position, b: Position, near: number): boolean {
    if (!this.index) return false;
    for (const n of this.index.search(...BoxOfPositions([a, b]))) {
      const [p, q] = this.ends[n]!;
      for (const x of lineIntersect(Segment(a, b), Segment(p, q)).features) {
        const [lng, lat] = x.geometry.coordinates;
        if (Math.abs(lng! - a[0]!) > near || Math.abs(lat! - a[1]!) > near) return true;
      }
    }
    return false;
  }
}

/** The four ways out of a box from a point inside it, straight along longitude or latitude */
const WAYS = ["east", "north", "west", "south"] as const;
type Way = (typeof WAYS)[number];

function WayOut(p: Position, way: Way, box: Box): Position {
  switch (way) {
    case "east":
      return [box[2], p[1]!];
    case "west":
      return [box[0], p[1]!];
    case "north":
      return [p[0]!, box[3]];
    case "south":
      return [p[0]!, box[1]];
  }
}

/** Where a point on the edge of the box is along it, counterclockwise from the south-west corner */
function AlongBox(p: Position, box: Box): number {
  const [x0, y0, x1, y1] = box;
  const [w, h] = [x1 - x0, y1 - y0];
  if (p[1] === y0) return p[0]! - x0;
  if (p[0] === x1) return w + (p[1]! - y0);
  if (p[1] === y1) return w + h + (x1 - p[0]!);
  return 2 * w + h + (y1 - p[1]!);
}

/**
 * The polygon on one side of a blade: the blade with its ways out, closed along the edge of the box (counterclockwise
 * from where the last way out ends to where the first one starts)
 */
function SideOf(path: Position[], box: Box): Position[] {
  const [x0, y0, x1, y1] = box;
  const [w, h] = [x1 - x0, y1 - y0];
  const perimeter = 2 * (w + h);
  const corners: [number, Position][] = [
    [w, [x1, y0]],
    [w + h, [x1, y1]],
    [2 * w + h, [x0, y1]],
    [perimeter, [x0, y0]],
  ];
  const from = AlongBox(path[path.length - 1]!, box);
  let to = AlongBox(path[0]!, box);
  if (to <= from) to += perimeter;
  const ring = path.slice();
  for (const lap of [0, perimeter]) {
    for (const [t, corner] of corners) if (t + lap > from && t + lap < to) ring.push(corner);
  }
  ring.push(path[0]!);
  return ring;
}

/**
 * Whether a line goes inside a polygon: the line is cut where it meets the polygon's rings, and the middle of the first
 * segment of each piece (which is all inside or all outside) is looked at
 */
function Enters(polygon: Polygon, line: Position[]): Result<boolean, SplitReason> {
  const pieces = CutLine(line, polygon);
  if (!pieces.ok) return pieces;
  return {
    ok: true,
    value: pieces.value.some(([a, b]) => booleanPointInPolygon([(a![0]! + b![0]!) / 2, (a![1]! + b![1]!) / 2], polygon, { ignoreBoundary: true })),
  };
}

/**
 * Cuts a polygon (its rings) by a line across it (see the top of this file). The polygon itself when the line does
 * not cut it
 */
function CutPolygonByLine(rings: Position[][], line: Position[], precision: number): Result<Parts, SplitReason> {
  const shapeBox = BoxOfPositions(rings[0] ?? []);
  if (!BoxesMeet(shapeBox, BoxOfPositions(line))) return { ok: true, value: [rings] };
  const polygon: Polygon = { type: "Polygon", coordinates: rings };
  const [first, last] = [line[0]!, line[line.length - 1]!];
  const near = 10 ** -precision;

  // A box around both, with room so the ways out end off the shape and the blade
  const b = BoxOfPositions(line, shapeBox.slice() as Box);
  const pad = Math.max(b[2] - b[0], b[3] - b[1], 1e-9);
  const box: Box = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
  const shape = new Segments(rings);
  const blade = new Segments([line]);
  // A way out goes off the shape and the blade. Not back over the blade's own last segment: line-intersect does not
  // see overlapping segments
  const back = (end: Position, next: Position, way: Way): boolean => {
    const [dx, dy] = [next[0]! - end[0]!, next[1]! - end[1]!];
    return { east: dx > 0 && dy === 0, west: dx < 0 && dy === 0, north: dy > 0 && dx === 0, south: dy < 0 && dx === 0 }[way];
  };
  const free = (end: Position, next: Position) =>
    WAYS.filter((way) => {
      const out = WayOut(end, way, box);
      // The blade's own segments meet it at its end only (a blade that does not cross itself)
      return !back(end, next, way) && !shape.meetsBeyond(end, out, near) && !blade.meetsBeyond(end, out, 0);
    });
  const fromFirst = free(first, line[1]!);
  const fromLast = free(last, line[line.length - 2]!);
  let path: Position[] | null = null;
  for (const a of fromFirst) {
    for (const z of fromLast) {
      const [start, end] = [WayOut(first, a, box), WayOut(last, z, box)];
      // The two ways out apart (on the same line they would overlap)
      if (a === z && (a === "east" || a === "west" ? first[1] === last[1] : first[0] === last[0])) continue;
      if (lineIntersect(Segment(first, start), Segment(last, end)).features.length > 0) continue;
      path = [start, ...line, end];
      break;
    }
    if (path) break;
  }
  if (!path) {
    // No way out, but the blade does not go inside the shape (an end on its edge, the blade going away from it, as a
    // blade from an earlier cut does): not cut. Otherwise an end is inside, in a hole, or closed in
    const enters = Enters(polygon, line);
    if (!enters.ok) return enters;
    if (!enters.value) return { ok: true, value: [rings] };
    return { ok: false, reason: "blade-end-enclosed", detail: { position: fromFirst.length === 0 ? first : last } };
  }

  const side = AsFeature([SideOf(path, box)]);
  const inside = Clip(() => intersect({ type: "FeatureCollection", features: [AsFeature(rings), side] }));
  if (!inside.ok) return inside;
  const outside = Clip(() => difference({ type: "FeatureCollection", features: [AsFeature(rings), side] }));
  if (!outside.ok) return outside;
  if (inside.value.length === 0 || outside.value.length === 0) return { ok: true, value: [rings] };
  return { ok: true, value: [...inside.value, ...outside.value] };
}

/** Cuts a polygon (its rings) into what is inside a polygon blade and what is outside it */
function CutPolygonByPolygon(rings: Position[][], blade: Parts): Result<Parts, SplitReason> {
  if (!BoxesMeet(BoxOfPositions(rings[0] ?? []), BoxOfPositions(blade.flatMap((p) => p[0] ?? [])))) return { ok: true, value: [rings] };
  const inside = Clip(() => intersect({ type: "FeatureCollection", features: [AsFeature(rings), AsMulti(blade)] }));
  if (!inside.ok) return inside;
  const outside = Clip(() => difference({ type: "FeatureCollection", features: [AsFeature(rings), AsMulti(blade)] }));
  if (!outside.ok) return outside;
  if (inside.value.length === 0 || outside.value.length === 0) return { ok: true, value: [rings] };
  return { ok: true, value: [...inside.value, ...outside.value] };
}

/** Cuts a line where the blade crosses or touches it. Pieces of no length (line-split leaves some at vertices) are left out */
function CutLine(line: Position[], blade: SplitBlade): Result<Position[][], SplitReason> {
  try {
    const pieces = lineSplit({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: line } }, blade as never)
      .features.map((f) => (f.geometry as LineString).coordinates)
      .filter((c) => c.some((p) => !SamePosition(p, c[0]!)));
    return { ok: true, value: pieces.length > 1 ? pieces : [line] };
  } catch (e) {
    return Failed(e);
  }
}

/** The blades checked, with consecutive equal positions of their lines dropped */
function CheckBlades(blades: readonly SplitBlade[]): Result<SplitBlade[], SplitReason> {
  if (blades.length === 0) return { ok: false, reason: "no-blade" };
  const out: SplitBlade[] = [];
  for (const [n, blade] of blades.entries()) {
    const type = (blade as { type?: unknown } | null)?.type;
    if (type !== "LineString" && type !== "MultiLineString" && type !== "Polygon" && type !== "MultiPolygon") {
      return { ok: false, reason: "invalid-blade", detail: { blade: n, type } };
    }
    const parts = ToParts(blade as EditableGeometry);
    if (!parts.every((rings) => Array.isArray(rings) && rings.every((r) => Array.isArray(r) && r.every(IsPosition)))) {
      return { ok: false, reason: "invalid-blade", detail: { blade: n } };
    }
    if (type === "Polygon" || type === "MultiPolygon") {
      out.push(blade);
      continue;
    }
    const lines = parts.map(([line]) => (line ?? []).filter((p, i, a) => i === 0 || !SamePosition(p, a[i - 1]!)));
    if (lines.length === 0 || lines.some((l) => l.length < 2)) return { ok: false, reason: "invalid-blade", detail: { blade: n } };
    if (lines.some((l) => PartCrossings([l], false).points.length > 0)) return { ok: false, reason: "blade-crosses-itself", detail: { blade: n } };
    out.push(type === "LineString" ? { type, coordinates: lines[0]! } : { type, coordinates: lines });
  }
  return { ok: true, value: out };
}

/** The parts the items are in, each once, in the order they first appear. A whole Multi* is all its parts */
function TargetsOf(value: DrawCollection, items: Selection): Result<Target[][], SplitReason> {
  const index = IndexFeatures(value);
  const seen = new Set<string>();
  const groups: Target[][] = [];
  for (const item of items as readonly SelectionItem[]) {
    const r = ResolveItem(value, index, item);
    if (!r.ok) return r;
    const fi = r.value.featureIndex;
    const g = value.features[fi]!.geometry;
    if (g.type === "Point" || g.type === "MultiPoint") return { ok: false, reason: "not-splittable", detail: { featureId: item.featureId, type: g.type } };
    const parts = item.kind === "feature" && IsMulti(g.type) ? ToParts(g).map((_, p) => p) : [r.value.part];
    const group: Target[] = [];
    for (const part of parts) {
      const key = `${fi}/${part}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (IsAreal(g.type)) {
        for (let ring = 0; ring < ToParts(g)[part]!.length; ring++) {
          const closed = CheckClosed(value, fi, part, ring);
          if (!closed.ok) return closed;
        }
      }
      group.push({ fi, part });
    }
    if (group.length > 0) groups.push(group);
  }
  return { ok: true, value: groups };
}

/** Cuts one part by all the blades, one after the other; the rounded pieces, or null when it is not cut */
function CutPart(value: DrawCollection, { fi, part }: Target, blades: readonly SplitBlade[], precision: number): Result<SplitCut | null, SplitReason> {
  const f = value.features[fi]!;
  const rings = ToParts(f.geometry)[part]!;
  if (IsAreal(f.geometry.type)) {
    let pieces: Parts = [rings];
    for (const blade of blades) {
      const next: Parts = [];
      for (const piece of pieces) {
        if (blade.type === "Polygon" || blade.type === "MultiPolygon") {
          const r = CutPolygonByPolygon(piece, ToParts(blade));
          if (!r.ok) return r;
          next.push(...r.value);
          continue;
        }
        let cut: Parts = [piece];
        for (const [line] of ToParts(blade)) {
          const more: Parts = [];
          for (const p of cut) {
            const r = CutPolygonByLine(p, line!, precision);
            if (!r.ok) return r;
            more.push(...r.value);
          }
          cut = more;
        }
        next.push(...cut);
      }
      pieces = next;
    }
    if (pieces.length < 2) return { ok: true, value: null };
    const rounded = Rounded(pieces, precision);
    if (!rounded.ok) return { ...rounded, detail: { featureId: f.id, part, ...(rounded.detail as object) } };
    const polygons = rounded.value.map((coordinates): Polygon => ({ type: "Polygon", coordinates }));
    // The largest first (a stable sort: ties keep polyclip-ts' order)
    const areas = new Map(polygons.map((p) => [p, area(p)]));
    polygons.sort((a, b) => areas.get(b)! - areas.get(a)!);
    return { ok: true, value: { featureId: f.id, part, pieces: polygons } };
  }

  let pieces: Position[][] = [rings[0]!];
  for (const blade of blades) {
    const next: Position[][] = [];
    for (const piece of pieces) {
      const r = CutLine(piece, blade);
      if (!r.ok) return r;
      next.push(...r.value);
    }
    pieces = next;
  }
  if (pieces.length < 2) return { ok: true, value: null };
  const lines: LineString[] = [];
  for (const [n, piece] of pieces.entries()) {
    const clean: Position[] = [];
    for (const p of piece) {
      const q = RoundPosition(p, precision);
      if (clean.length === 0 || !SamePosition(clean[clean.length - 1]!, q)) clean.push(q);
    }
    if (clean.length < 2) return { ok: false, reason: "degenerate-result", detail: { featureId: f.id, part, piece: n } };
    lines.push({ type: "LineString", coordinates: clean });
  }
  return { ok: true, value: { featureId: f.id, part, pieces: lines } };
}

function Cut(value: DrawCollection, targets: Target[], blades: readonly SplitBlade[], precision: number): SplitResult {
  const cuts: SplitCut[] = [];
  for (const target of targets) {
    const r = CutPart(value, target, blades, precision);
    if (!r.ok) return r;
    if (r.value) cuts.push(r.value);
  }
  return cuts.length > 0 ? { ok: true, value: cuts } : { ok: false, reason: "not-crossed" };
}

/**
 * Cuts the lines and polygons the items are in by the blades (see the top of this file). Items can be shapes, parts,
 * rings, segments or vertices; each picks the part it is in (a whole Multi* all its parts). Line blades are lines
 * across: one that crosses itself → `blade-crosses-itself`, one ending inside a polygon it would cut →
 * `blade-end-enclosed`. Gives the pieces of each part that was cut; parts no blade cuts are not in it, and when none
 * is cut → `not-crossed`. The value is not changed (see PlaceSplit)
 */
export function SplitShapes(value: DrawCollection, items: Selection, blades: readonly SplitBlade[], options: SplitOptions = {}): SplitResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const checked = CheckBlades(blades);
  if (!checked.ok) return checked;
  const targets = TargetsOf(value, items);
  if (!targets.ok) return targets;
  return Cut(value, targets.value.flat(), checked.value, precision);
}

/**
 * Cuts the shape the first item picks (a whole shape: all its parts) by the shapes the other items pick, which stay as
 * they are (a part is a blade on its own: a line or a polygon). Otherwise as SplitShapes. Nothing besides the first →
 * `no-blade`
 */
export function SplitByShapes(value: DrawCollection, items: Selection, options: SplitOptions = {}): SplitResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const found = TargetsOf(value, items);
  if (!found.ok) return found;
  const [targets = [], ...rest] = found.value;
  const own = new Set(targets.map((t) => `${t.fi}/${t.part}`));
  const blades: SplitBlade[] = rest
    .flat()
    .filter((t) => !own.has(`${t.fi}/${t.part}`))
    .map(({ fi, part }) => {
      const g = value.features[fi]!.geometry;
      const rings = ToParts(g)[part]!;
      return IsAreal(g.type) ? { type: "Polygon", coordinates: rings } : { type: "LineString", coordinates: rings[0]! };
    });
  const checked = CheckBlades(blades);
  if (!checked.ok) return checked;
  return Cut(value, targets, checked.value, precision);
}

/**
 * Whether SplitByShapes would have something to cut and something to cut it with: the items are all in lines and
 * polygons, and some part is picked by an item after the first and not by the first one. Assumes the items are valid
 * for the value (as a draw's selection is)
 */
export function CanSplitByShapes(value: DrawCollection, items: Selection): boolean {
  if (items.length < 2) return false;
  const features = new Map(value.features.map((f) => [f.id, f]));
  const groups: string[][] = [];
  for (const item of items) {
    const g = features.get(item.featureId)?.geometry;
    if (!g || g.type === "Point" || g.type === "MultiPoint") return false;
    const key = `${typeof item.featureId}:${String(item.featureId)}/`;
    if (!IsMulti(g.type)) groups.push([key + 0]);
    else if (item.kind === "feature") groups.push(ToParts(g).map((_, p) => key + p));
    else groups.push([key + (item.path[0] ?? 0)]);
  }
  const first = new Set(groups[0]);
  return groups.slice(1).some((g) => g.some((k) => !first.has(k)));
}

/** How pieces go into the value: `multi` as parts of the same feature, `features` each in a feature of its own */
export type SplitAs = "multi" | "features";

export type PlaceSplitOptions = {
  /** Default `features` */
  as?: SplitAs;
  /**
   * Whether the number of features may change (default true). False when the value is a single Geometry / Feature:
   * then `features` is refused, as is a feature left with no part (`not-single-feature`)
   */
  allowNewFeature?: boolean;
  /** The id of a new feature (`features`). Default crypto.randomUUID() */
  createId?: (geometry: EditableGeometry) => FeatureId;
};

export type PlaceSplitReason = EditReason | "not-single-feature" | "duplicate-id";

export type PlaceSplitResult = Result<{ value: DrawCollection; selection: Selection }, PlaceSplitReason>;

const PieceParts = (pieces: (LineString | Polygon)[]): Parts => pieces.map((p) => (p.type === "Polygon" ? p.coordinates : [p.coordinates]));

/** A copy of the properties for a new feature (JSON values; a shared nested object would change with the other) */
const CopyProperties = (p: DrawFeature["properties"]) => (p == null ? p : (JSON.parse(JSON.stringify(p)) as DrawFeature["properties"]));

/**
 * Puts the pieces of SplitShapes into the value, each in place of the part it was cut from:
 * - `multi`: the pieces become parts of the same feature (a LineString / Polygon cut in two becomes a Multi*); the id
 *   stays
 * - `features`: the first piece takes the part's place in its feature (id, properties), and each other piece becomes a
 *   new feature right after it, with the same type (a part of a Multi* a Multi* of one part) and a copy of the
 *   properties
 * A cut with no pieces removes its part, and a feature left with no part goes. The pieces become the selection (a
 * feature as a whole when it has nothing else); selected items of features not touched are kept
 */
export function PlaceSplit(value: DrawCollection, selection: Selection, cuts: readonly SplitCut[], options: PlaceSplitOptions = {}): PlaceSplitResult {
  const as = options.as ?? "features";
  const allowNew = options.allowNewFeature ?? true;
  if (as === "features" && !allowNew && cuts.some((c) => c.pieces.length > 1)) return { ok: false, reason: "not-single-feature" };
  const index = IndexFeatures(value);
  const byFeature = new Map<number, Map<number, (LineString | Polygon)[]>>();
  for (const cut of cuts) {
    const fi = index.get(cut.featureId);
    if (fi === undefined) return { ok: false, reason: "unknown-feature", detail: { featureId: cut.featureId } };
    if (cut.part >= ToParts(value.features[fi]!.geometry).length) return { ok: false, reason: "invalid-path", detail: { featureId: cut.featureId, part: cut.part } };
    byFeature.set(fi, (byFeature.get(fi) ?? new Map()).set(cut.part, cut.pieces));
  }

  const ids = new Set<FeatureId>(value.features.map((f) => f.id));
  const createId = options.createId ?? (() => crypto.randomUUID());
  const features: DrawFeature[] = [];
  const items: SelectionItem[] = [];
  for (const [fi, f] of value.features.entries()) {
    const cut = byFeature.get(fi);
    if (!cut) {
      features.push(f);
      continue;
    }
    const type = f.geometry.type;
    const parts: Parts = [];
    const mine: number[] = [];
    const added: DrawFeature[] = [];
    for (const [p, rings] of ToParts(f.geometry).entries()) {
      const pieces = cut.get(p);
      if (!pieces) {
        parts.push(rings);
        continue;
      }
      const placed = as === "multi" ? PieceParts(pieces) : PieceParts(pieces.slice(0, 1));
      for (const piece of placed) {
        mine.push(parts.length);
        parts.push(piece);
      }
      if (as === "multi") continue;
      for (const piece of PieceParts(pieces.slice(1))) {
        const geometry = FromParts(type, [piece]);
        const id = createId(geometry);
        if (!(typeof id === "string" || (typeof id === "number" && Number.isFinite(id))))
          throw new TypeError(`kazamap-draw: createId must return a string or a finite number: ${String(id)}`);
        if (ids.has(id)) return { ok: false, reason: "duplicate-id", detail: { id } };
        ids.add(id);
        added.push({ type: "Feature", id, properties: CopyProperties(f.properties), geometry });
      }
    }
    if (parts.length === 0) {
      if (!allowNew) return { ok: false, reason: "not-single-feature", detail: { featureId: f.id } };
    } else {
      const multi = IsMulti(type) || parts.length > 1;
      const nextType = multi ? (IsAreal(type) ? "MultiPolygon" : "MultiLineString") : type;
      features.push(WithGeometry(f, FromParts(nextType, parts)));
      if (mine.length === parts.length) items.push({ kind: "feature", featureId: f.id, path: [] });
      else for (const p of mine) items.push({ kind: "part", featureId: f.id, path: [p] });
    }
    for (const a of added) {
      features.push(a);
      items.push({ kind: "feature", featureId: a.id, path: [] });
    }
  }
  const touched = new Set([...byFeature.keys()].map((fi) => value.features[fi]!.id));
  return { ok: true, value: { value: { ...value, features }, selection: [...selection.filter((s) => !touched.has(s.featureId)), ...items] } };
}
