import Flatbush from "flatbush";
import type { LineString, Position } from "geojson";
import { lineIntersect } from "@turf/line-intersect";
import { IsAreal, SamePosition, ToParts, VertexCount } from "./geometry.js";
import { RingKey, type MoveTarget } from "./edit.js";
import type { DrawCollection } from "./types.js";

// Where a shape crosses itself: the validator's self-intersections (ValidateFeature), and the live check
// while something moves (CrossingWatch). Both use the same rule, so they give the same answer for the same shapes:
// - only segments of the same part (a polygon's rings with each other, a line with itself); parts of a Multi* are not
//   compared with each other
// - segments of the same ring that share an end (by position) do not cross; segments of different rings do (a hole
//   touching its outer ring at a vertex)
// - a touch (an end on the other segment) crosses; overlapping collinear segments do not
// Segments whose bounding boxes overlap (a flatbush index in lng/lat) are compared two at a time with
// @turf/line-intersect. Its sweepline over a whole part is not used: it misses crossings and touches on vertical
// edges with ends at the same longitude (`[[0,0],[0,1],[10,10],[0,10],[0,0]]` touches at [0,1] and gives none;
// 7.4.0), which drawn rectangles and snapping make all the time. With two segments it does not miss them.
// A whole part (the validator) takes ~23ms at 50,000 vertices (the sweepline ~39ms); while something moves only the
// segments that move are compared, with an index of the others built once per drag (~9ms; then ~0.03ms a frame for
// a dragged vertex), measured on a wavy ring

/** Where segments cross: the points, and the segments that cross */
export type Crossings = { points: Position[]; segments: [Position, Position][] };

export const NO_CROSSINGS: Crossings = { points: [], segments: [] };

/** A segment of a part: its ring and the index of its first vertex (the second is the next position in the ring) */
type SegmentRef = { ring: number; i: number };
type Box = [number, number, number, number];

const Segment = (a: Position, b: Position): LineString => ({ type: "LineString", coordinates: [a, b] });

function BoxOf(a: Position, b: Position): Box {
  return [Math.min(a[0]!, b[0]!), Math.min(a[1]!, b[1]!), Math.max(a[0]!, b[0]!), Math.max(a[1]!, b[1]!)];
}

/** Calls fn for every segment of a ring (a ring has as many as vertices, a line one fewer): `j` is the vertex its second end is */
function EachSegmentOf(areal: boolean, coords: Position[], fn: (i: number, j: number) => void): void {
  const n = areal ? VertexCount("Polygon", coords) : coords.length;
  const count = areal ? n : Math.max(n - 1, 0);
  for (let i = 0; i < count; i++) fn(i, areal && i + 1 === n ? 0 : i + 1);
}

/** Where two segments cross, by the rule above */
function CrossingPoints(p: [Position, Position], q: [Position, Position], sameRing: boolean): Position[] {
  if (sameRing && (SamePosition(p[0], q[0]) || SamePosition(p[0], q[1]) || SamePosition(p[1], q[0]) || SamePosition(p[1], q[1]))) return [];
  // Two features: line-intersect treats them as different rings (a shared end is a crossing), which is the rule for
  // different rings; for the same ring, the shared ends were left out above
  return lineIntersect(Segment(p[0], p[1]), Segment(q[0], q[1])).features.map((x) => x.geometry.coordinates);
}

/** Collects crossings, each point and segment once */
class Collector {
  private readonly points = new Map<string, Position>();
  private readonly segments = new Map<string, [Position, Position]>();

  compare(s: SegmentRef, p: [Position, Position], t: SegmentRef, q: [Position, Position]): void {
    const found = CrossingPoints(p, q, s.ring === t.ring);
    if (found.length === 0) return;
    for (const x of found) this.points.set(x.join(","), x);
    this.segments.set(`${s.ring}/${s.i}`, p);
    this.segments.set(`${t.ring}/${t.i}`, q);
  }

  get empty(): boolean {
    return this.points.size === 0;
  }

  result(): Crossings {
    return this.empty ? NO_CROSSINGS : { points: [...this.points.values()], segments: [...this.segments.values()] };
  }
}

/** The segments of a part with their ends */
function PartSegments(rings: Position[][], areal: boolean): { refs: SegmentRef[]; ends: [Position, Position][] } {
  const refs: SegmentRef[] = [];
  const ends: [Position, Position][] = [];
  rings.forEach((coords, ring) =>
    EachSegmentOf(areal, coords, (i) => {
      refs.push({ ring, i });
      ends.push([coords[i]!, coords[i + 1]!]);
    }),
  );
  return { refs, ends };
}

/** Indexes boxes; null when there are none (flatbush needs at least one) */
function IndexBoxes(boxes: readonly Box[]): Flatbush | null {
  if (boxes.length === 0) return null;
  const index = new Flatbush(boxes.length);
  for (const b of boxes) index.add(...b);
  index.finish();
  return index;
}

/** Where a part (a polygon's rings, or a line) crosses itself, every pair of its segments compared */
export function PartCrossings(rings: Position[][], areal: boolean): Crossings {
  const { refs, ends } = PartSegments(rings, areal);
  const index = IndexBoxes(ends.map(([a, b]) => BoxOf(a, b)));
  const out = new Collector();
  if (!index) return NO_CROSSINGS;
  ends.forEach((e, k) => {
    for (const n of index.search(...BoxOf(e[0], e[1]))) if (n > k) out.compare(refs[k]!, e, refs[n]!, ends[n]!);
  });
  return out.result();
}

type MovingSegment = SegmentRef & {
  /**
   * Both ends move: its position relative to the other moving segments does not change (everything moves by the same
   * delta), so those pairs are not compared again
   */
  whole: boolean;
};
type WatchedPart = { fi: number; part: number; fixed: Flatbush | null; fixedRefs: SegmentRef[]; fixedEnds: [Position, Position][]; moving: MovingSegment[] };

/**
 * Watches some vertices move by the same delta (a drag, the arrow keys) and finds where their segments cross the
 * rest of their part. `targets` are the moving vertices by ring (MovingVertices) in `from`, the value the move starts
 * from; the values given to `find` must have the same structure (the same features, parts and rings, only moved).
 * For a part that did not cross itself, `find` gives what PartCrossings gives (the pairs that do not move against
 * each other stay apart)
 */
export class CrossingWatch {
  private readonly parts: WatchedPart[] = [];

  constructor(from: DrawCollection, targets: ReadonlyMap<string, MoveTarget>) {
    const seen = new Set<string>();
    for (const t of targets.values()) {
      const key = `${t.fi}/${t.part}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const f = from.features[t.fi];
      if (!f || f.geometry.type === "Point" || f.geometry.type === "MultiPoint") continue;
      const areal = IsAreal(f.geometry.type);
      const rings = ToParts(f.geometry)[t.part] ?? [];
      const fixedRefs: SegmentRef[] = [];
      const fixedEnds: [Position, Position][] = [];
      const moving: MovingSegment[] = [];
      rings.forEach((coords, ring) => {
        const m = targets.get(RingKey(t.fi, t.part, ring));
        const Moves = (k: number) => !!m && (m.indices === "all" || m.indices.has(k));
        EachSegmentOf(areal, coords, (i, j) => {
          const [mi, mj] = [Moves(i), Moves(j)];
          if (mi || mj) moving.push({ ring, i, whole: mi && mj });
          else {
            fixedRefs.push({ ring, i });
            fixedEnds.push([coords[i]!, coords[i + 1]!]);
          }
        });
      });
      if (moving.length === 0) continue;
      this.parts.push({ fi: t.fi, part: t.part, fixed: IndexBoxes(fixedEnds.map(([a, b]) => BoxOf(a, b))), fixedRefs, fixedEnds, moving });
    }
  }

  /** Where the moving segments cross, in `value` (the moved `from`) */
  find(value: DrawCollection): Crossings {
    const out = new Collector();
    for (const w of this.parts) {
      const f = value.features[w.fi];
      const rings = f && ToParts(f.geometry)[w.part];
      if (!rings) continue;
      const ends = w.moving.map((s): [Position, Position] => [rings[s.ring]![s.i]!, rings[s.ring]![s.i + 1]!]);
      const boxes = ends.map(([a, b]) => BoxOf(a, b));
      // the moving segments against the ones that stay (those do not move: their ends in `from` are theirs now)
      if (w.fixed) {
        w.moving.forEach((s, k) => {
          for (const n of w.fixed!.search(...boxes[k]!)) out.compare(s, ends[k]!, w.fixedRefs[n]!, w.fixedEnds[n]!);
        });
      }
      // and against each other, where one changes shape (only one of its ends moves)
      const changing = w.moving.flatMap((s, k) => (s.whole ? [] : [k]));
      if (changing.length === 0) continue;
      const index = IndexBoxes(boxes)!;
      for (const k of changing) {
        for (const n of index.search(...boxes[k]!)) {
          // each pair once: two changing segments are compared from the lower one
          if (n === k || (!w.moving[n]!.whole && n < k)) continue;
          out.compare(w.moving[k]!, ends[k]!, w.moving[n]!, ends[n]!);
        }
      }
    }
    return out.result();
  }
}
