import Flatbush from "flatbush";
import type { LineString, Position } from "geojson";
import { distance } from "@turf/distance";
import { lineIntersect } from "@turf/line-intersect";
import type { Result } from "../result.js";
import { FromParts, SamePosition, ToParts, WithGeometry, type Parts } from "./geometry.js";
import { IndexFeatures, ResolveItem } from "./path.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, EditReason, Selection, SelectionItem } from "./types.js";

// Joining lines into one (pure; no map):
// - the nearest ends are joined; with three lines or more, the line whose end is nearest to an end of the joined line
//   so far goes next, until all are in. The joined line keeps the direction of the first line
// - ends that cross the other line near its end (an overshoot) are cut at the crossing; a crossing farther than
//   `trim` from either end is not cut (lines that cross in the middle are joined by their ends as they are)
// - ends apart are joined with a segment; ends within `merge` of each other become one point (the first line's end)
// Distances are in meters (@turf/distance, along the line for `trim`). Crossings come from @turf/line-intersect, two
// segments at a time whose boxes overlap (as in crossings.ts), and only for the segments within `trim` of the ends.
// @turf/line-split is not used: it cuts at every crossing along the whole line, and which piece is the overshoot
// would have to be found again; here only the ends are looked at

export type JoinOptions = {
  precision?: number;
  /**
   * An overshoot to cut, in meters (default 0: only ends that end exactly on the other line). Where two ends cross
   * each other, the crossing is the joint when it is at most this far from both ends (measured along each line);
   * what is beyond it is cut off
   */
  trim?: number;
  /** Ends at most this far apart (meters; default 0: the same point) become one point, the first line's end. Farther ends are joined with a segment */
  merge?: number;
};

export type JoinReason =
  | EditReason
  | "too-few-lines" // fewer than two lines to join
  | "not-a-line"; // an item is in a shape that is not a LineString / MultiLineString

export type JoinResult = Result<{ value: DrawCollection; selection: Selection }, JoinReason>;

/** A line to join: a LineString feature (part 0), or a part of a MultiLineString */
type LineRef = { fi: number; part: number };

const Segment = (a: Position, b: Position): LineString => ({ type: "LineString", coordinates: [a, b] });

const Meters = (a: Position, b: Position): number => distance(a, b, { units: "meters" });

function BoxOf(a: Position, b: Position): [number, number, number, number] {
  return [Math.min(a[0]!, b[0]!), Math.min(a[1]!, b[1]!), Math.max(a[0]!, b[0]!), Math.max(a[1]!, b[1]!)];
}

function IsNonNegative(v: unknown): v is number {
  return typeof v === "number" && v >= 0;
}

/** The lines the items are in, each once, in the order they first appear. A whole MultiLineString is all its parts */
function LinesOf(value: DrawCollection, items: Selection): Result<LineRef[], JoinReason> {
  const index = IndexFeatures(value);
  const seen = new Set<string>();
  const lines: LineRef[] = [];
  const add = (fi: number, part: number) => {
    const key = `${fi}/${part}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.push({ fi, part });
  };
  for (const item of items as readonly SelectionItem[]) {
    const r = ResolveItem(value, index, item);
    if (!r.ok) return r;
    const g = value.features[r.value.featureIndex]!.geometry;
    if (g.type !== "LineString" && g.type !== "MultiLineString") {
      return { ok: false, reason: "not-a-line", detail: { featureId: item.featureId, type: g.type } };
    }
    if (item.kind === "feature" && g.type === "MultiLineString") g.coordinates.forEach((_, p) => add(r.value.featureIndex, p));
    else add(r.value.featureIndex, r.value.part);
  }
  return { ok: true, value: lines };
}

/**
 * Where `a`'s last end and `b`'s first end cross within `trim` of both: the index of `a`'s segment and of `b`'s
 * segment, and the point (the one with the least cut off). Null when they do not
 */
function Overshoot(a: Position[], b: Position[], trim: number): { i: number; j: number; point: Position } | null {
  // The segments within `trim` of the end, with how far along the line from the end they begin
  const ends = (line: Position[], fromEnd: boolean): { k: number; near: Position; far: Position; along: number }[] => {
    const out: { k: number; near: Position; far: Position; along: number }[] = [];
    let along = 0;
    for (let s = 0; s < line.length - 1 && along <= trim; s++) {
      const k = fromEnd ? line.length - 2 - s : s;
      const near = fromEnd ? line[k + 1]! : line[k]!;
      const far = fromEnd ? line[k]! : line[k + 1]!;
      out.push({ k, near, far, along });
      along += Meters(near, far);
    }
    return out;
  };
  const as = ends(a, true);
  const bs = ends(b, false);
  if (as.length === 0 || bs.length === 0) return null;
  // Only segments whose boxes overlap are compared (an index of b's, as in crossings.ts)
  const index = new Flatbush(bs.length);
  for (const sb of bs) index.add(...BoxOf(sb.near, sb.far));
  index.finish();
  let best: { i: number; j: number; point: Position; cut: number } | null = null;
  for (const sa of as) {
    for (const n of index.search(...BoxOf(sa.near, sa.far))) {
      const sb = bs[n]!;
      for (const x of lineIntersect(Segment(sa.far, sa.near), Segment(sb.near, sb.far)).features) {
        const point = x.geometry.coordinates;
        const da = sa.along + Meters(sa.near, point);
        const db = sb.along + Meters(sb.near, point);
        if (da > trim || db > trim) continue;
        if (!best || da + db < best.cut) best = { i: sa.k, j: sb.k, point, cut: da + db };
      }
    }
  }
  return best;
}

/** `a` then `b`, joined at `a`'s last end and `b`'s first end */
function Connect(a: Position[], b: Position[], trim: number, merge: number, precision: number): Position[] {
  let head: Position[];
  let tail: Position[];
  const cut = Overshoot(a, b, trim);
  if (cut) {
    head = [...a.slice(0, cut.i + 1), RoundPosition(cut.point, precision)];
    tail = b.slice(cut.j + 1);
  } else if (a.length > 0 && b.length > 0 && Meters(a[a.length - 1]!, b[0]!) <= merge) {
    head = a;
    tail = b.slice(1);
  } else {
    head = a;
    tail = b;
  }
  // A rounded crossing can land on a vertex next to it
  while (head.length > 1 && SamePosition(head[head.length - 1]!, head[head.length - 2]!)) head = head.slice(0, -1);
  while (tail.length > 0 && head.length > 0 && SamePosition(tail[0]!, head[head.length - 1]!)) tail = tail.slice(1);
  return [...head, ...tail];
}

/**
 * Joins the lines the items are in into one line (see the rules at the top of this file). Items can be shapes, parts,
 * segments or vertices; each picks the line it is in (a whole MultiLineString picks all its parts). The first line
 * (in the order of `items`) keeps its place: its feature (id, properties) or its part of a MultiLineString. The other
 * lines are removed: a part from its MultiLineString, a feature when none of its lines is left. Types are not changed
 * (a MultiLineString left with one part stays a MultiLineString). The joined line becomes the selection (the feature,
 * or its part when the MultiLineString has others); selected items of features not touched are kept
 */
export function JoinLines(value: DrawCollection, selection: Selection, items: Selection, options: JoinOptions = {}): JoinResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const trim = options.trim ?? 0;
  const merge = options.merge ?? 0;
  if (!IsNonNegative(trim) || !IsNonNegative(merge)) return { ok: false, reason: "invalid-number", detail: { trim, merge } };

  const found = LinesOf(value, items);
  if (!found.ok) return found;
  const lines = found.value;
  if (lines.length < 2) return { ok: false, reason: "too-few-lines", detail: { count: lines.length } };
  const coords = lines.map(({ fi, part }) => ToParts(value.features[fi]!.geometry)[part]![0]!);
  const empty = coords.findIndex((c) => c.length === 0);
  if (empty >= 0) {
    const { fi, part } = lines[empty]!;
    return { ok: false, reason: "too-few-vertices", detail: { featureId: value.features[fi]!.id, part, min: 1, remaining: 0 } };
  }

  // Greedy: the remaining line with the end nearest to an end of the chain goes next (ties: the earlier line, the
  // chain's last end, the line's first end)
  let chain = coords[0]!;
  const remaining = coords.slice(1);
  while (remaining.length > 0) {
    let best = { n: 0, atEnd: true, fromStart: true, d: Infinity };
    remaining.forEach((line, n) => {
      for (const atEnd of [true, false]) {
        for (const fromStart of [true, false]) {
          const d = Meters(atEnd ? chain[chain.length - 1]! : chain[0]!, fromStart ? line[0]! : line[line.length - 1]!);
          if (d < best.d) best = { n, atEnd, fromStart, d };
        }
      }
    });
    const line = remaining.splice(best.n, 1)[0]!;
    // Joined at the chain's last end, with the chain turned around and back when it is its first end
    const a = best.atEnd ? chain : chain.slice().reverse();
    const b = best.fromStart ? line : line.slice().reverse();
    const joined = Connect(a, b, trim, merge, precision);
    chain = best.atEnd ? joined : joined.reverse();
  }

  // The first line takes the joined line; the others go
  const first = lines[0]!;
  const removed = new Map<number, Set<number>>();
  for (const { fi, part } of lines.slice(1)) removed.set(fi, (removed.get(fi) ?? new Set<number>()).add(part));
  const gone = new Set<number>();
  const features = value.features.slice();
  let firstPart = first.part;
  let firstParts = 0;
  for (const fi of new Set([first.fi, ...removed.keys()])) {
    const f = value.features[fi]!;
    const parts = ToParts(f.geometry);
    const drop = removed.get(fi) ?? new Set<number>();
    if (fi !== first.fi && drop.size >= parts.length) {
      gone.add(fi);
      continue;
    }
    const next: Parts = [];
    parts.forEach((rings, p) => {
      if (fi === first.fi && p === first.part) {
        firstPart = next.length;
        next.push([chain]);
      } else if (!drop.has(p)) next.push(rings);
    });
    if (fi === first.fi) firstParts = next.length;
    features[fi] = WithGeometry(f, FromParts(f.geometry.type, next));
  }

  const firstFeature = value.features[first.fi]!;
  const touched = new Set([first.fi, ...removed.keys()].map((fi) => value.features[fi]!.id));
  const item: SelectionItem =
    firstFeature.geometry.type === "MultiLineString" && firstParts > 1
      ? { kind: "part", featureId: firstFeature.id, path: [firstPart] }
      : { kind: "feature", featureId: firstFeature.id, path: [] };
  return {
    ok: true,
    value: {
      value: { ...value, features: features.filter((_, fi) => !gone.has(fi)) },
      selection: [...selection.filter((s) => !touched.has(s.featureId)), item],
    },
  };
}

/**
 * Whether JoinLines would have lines to join for these items: they are all in LineString / MultiLineString features
 * and pick two lines or more. Assumes the items are valid for the value (as a draw's selection is)
 */
export function CanJoinLines(value: DrawCollection, items: Selection): boolean {
  if (items.length === 0) return false;
  const features = new Map(value.features.map((f) => [f.id, f]));
  const lines = new Set<string>();
  for (const item of items) {
    const g = features.get(item.featureId)?.geometry;
    if (g?.type !== "LineString" && g?.type !== "MultiLineString") return false;
    const key = `${typeof item.featureId}:${String(item.featureId)}/`;
    if (g.type === "LineString") lines.add(key);
    else if (item.kind === "feature") g.coordinates.forEach((_, p) => lines.add(key + p));
    else lines.add(key + (item.path[0] ?? 0));
  }
  return lines.size >= 2;
}
