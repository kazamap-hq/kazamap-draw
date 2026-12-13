import type { Position } from "geojson";
import type { Result } from "../result.js";
import { InsertVertex } from "./edit.js";
import { FromParts, SamePosition, ToParts, WithGeometry } from "./geometry.js";
import { JoinLines, type JoinReason } from "./join.js";
import { IndexFeatures, ResolveItem, type FeatureIndex, type ResolvedItem } from "./path.js";
import { UnionPolygons, type PolygonsReason } from "./polygons.js";
import { CheckPrecision, DEFAULT_PRECISION, RoundPosition } from "./precision.js";
import type { DrawCollection, Selection, SelectionItem, VertexRef } from "./types.js";

// Joining by snapping (pure; no map): the entry points of the map's "join on snap" (a vertex dragged onto another
// shape, a line drawn on from the end of one), on top of JoinLines, InsertVertex and UnionPolygons:
// - a line's end onto another line's end: JoinLines (the line snapped to keeps its feature and direction)
// - a line's end onto another line's edge (a T junction): that line gets a vertex there (InsertVertex). It is not cut
// - a line's end onto a vertex in the middle of another line: already a junction, nothing more to do
// - a polygon's vertex onto another polygon (a vertex or an edge): UnionPolygons (the polygon snapped to keeps its
//   feature), refused when they do not share an edge or overlap afterwards (`not-connected`)
// Nothing about the connection is remembered (no topology). "Another" line or polygon is another feature, or another
// part of the same Multi*

export type ConnectReason =
  | JoinReason
  | PolygonsReason
  | "nothing-to-join" // what was snapped to is not something to join with (see ConnectionOf)
  | "not-connected" // the polygons neither share an edge nor overlap (they touch at a point, or are apart)
  | "not-a-line-end" // ExtendLine: the vertex is not an end of a line
  | "closes-ring"; // ConnectDrawnLine: the drawn line starts and ends on the same line (it would close a ring)

/** Where the vertex was snapped to: a vertex, or a point on an edge (`ref` is the edge's first vertex) */
export type ConnectTarget = { kind: "vertex" | "edge"; ref: VertexRef; position: Position };

/** How a vertex connects to what it was snapped to (see the top of this file); null: it does not */
export type Connection = "joinLines" | "junction" | "addJunction" | "unionPolygons";

export type ConnectOptions = { precision?: number };

export type ConnectResult = Result<
  {
    value: DrawCollection;
    selection: Selection;
    /** What was done; `junction`: nothing more (the end is on a vertex of the other line already) */
    connection: Connection;
  },
  ConnectReason
>;

const IsLine = (type: string) => type === "LineString" || type === "MultiLineString";
const IsPolygon = (type: string) => type === "Polygon" || type === "MultiPolygon";

/** Feature indexes per value (ConnectionOf runs on every frame of a drag; values are never changed in place) */
const Indexes = new WeakMap<DrawCollection, FeatureIndex>();

function Resolve(value: DrawCollection, ref: VertexRef, kind: "vertex" | "segment" = "vertex"): Result<ResolvedItem, ConnectReason> {
  let index = Indexes.get(value);
  if (!index) Indexes.set(value, (index = IndexFeatures(value)));
  return ResolveItem(value, index, { kind, ...ref });
}

/** The vertex is the first or the last of its line (a LineString, or a part of a MultiLineString) */
function IsEnd(value: DrawCollection, r: ResolvedItem): boolean {
  const g = value.features[r.featureIndex]!.geometry;
  if (!IsLine(g.type)) return false;
  const line = ToParts(g)[r.part]![0]!;
  return line.length >= 2 && (r.index === 0 || r.index === line.length - 1);
}

const SameLine = (a: ResolvedItem, b: ResolvedItem) => a.featureIndex === b.featureIndex && a.part === b.part;

/** Whether two vertices are on the same line or polygon (a LineString, or the same part of a Multi*) */
export function OnSameLine(value: DrawCollection, a: VertexRef, b: VertexRef): boolean {
  const ra = Resolve(value, a);
  const rb = Resolve(value, b);
  return ra.ok && rb.ok && SameLine(ra.value, rb.value);
}

/** Whether the vertex is an end of a line (a line can be drawn on from it: ExtendLine) */
export function IsLineEnd(value: DrawCollection, ref: VertexRef): boolean {
  const r = Resolve(value, ref);
  return r.ok && IsEnd(value, r.value);
}

/**
 * How the vertex `from` connects to the target it was snapped to, by the rules at the top of this file; null when it
 * does not (a point, the middle of a line, a line onto a polygon or the other way round, the same line or polygon).
 * Only looks at the types and the addresses (cheap enough for every frame of a drag)
 */
export function ConnectionOf(value: DrawCollection, from: VertexRef, target: Omit<ConnectTarget, "position">): Connection | null {
  const a = Resolve(value, from);
  const b = Resolve(value, target.ref, target.kind === "edge" ? "segment" : "vertex");
  if (!a.ok || !b.ok) return null;
  if (a.value.featureIndex === b.value.featureIndex && a.value.part === b.value.part) return null;
  const ta = value.features[a.value.featureIndex]!.geometry.type;
  const tb = value.features[b.value.featureIndex]!.geometry.type;
  if (IsLine(ta) && IsLine(tb)) {
    if (!IsEnd(value, a.value)) return null;
    if (target.kind === "edge") return "addJunction";
    return IsEnd(value, b.value) ? "joinLines" : "junction";
  }
  return IsPolygon(ta) && IsPolygon(tb) ? "unionPolygons" : null;
}

/**
 * Connects the vertex `from` to the target it was snapped to (see the top of this file). `value` is after the move:
 * `from` is at the target's position already. What is joined becomes the selection (JoinLines', UnionPolygons'
 * rules); for a junction, `selection` is kept (with its addresses moved past the vertex inserted)
 */
export function ConnectAt(value: DrawCollection, selection: Selection, from: VertexRef, target: ConnectTarget, options: ConnectOptions = {}): ConnectResult {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const connection = ConnectionOf(value, from, target);
  if (!connection) return { ok: false, reason: "nothing-to-join" };
  const to: SelectionItem = { kind: "vertex", ...target.ref };
  const moved: SelectionItem = { kind: "vertex", ...from };
  if (connection === "junction") return { ok: true, value: { value, selection, connection } };
  if (connection === "addJunction") {
    const r = InsertVertex(value, selection, target.ref, target.position, { precision });
    return r.ok ? { ok: true, value: { value: r.value.value, selection: r.value.selection, connection } } : r;
  }
  if (connection === "joinLines") {
    // The ends are at the same position: they become one point (merge 0 is enough)
    const r = JoinLines(value, selection, [to, moved], { precision });
    return r.ok ? { ok: true, value: { ...r.value, connection } } : r;
  }
  const r = UnionPolygons(value, selection, [to, moved], { precision });
  if (!r.ok) return r;
  // One polygon when they joined: the feature snapped to has one part fewer than both had (the moved one is gone)
  const home = Resolve(value, target.ref, target.kind === "edge" ? "segment" : "vertex");
  const source = Resolve(value, from);
  if (!home.ok || !source.ok) return { ok: false, reason: "nothing-to-join" };
  const homeFeature = value.features[home.value.featureIndex]!;
  const before = ToParts(homeFeature.geometry).length;
  const after = r.value.value.features.find((f) => f.id === homeFeature.id);
  const expected = before - (source.value.featureIndex === home.value.featureIndex ? 1 : 0);
  if (!after || ToParts(after.geometry).length > expected) return { ok: false, reason: "not-connected" };
  return { ok: true, value: { ...r.value, connection } };
}

/**
 * Draws a line on from one of its ends: `positions` start at the end (`end`) and go on from it (rounded; a position
 * equal to the one before it is dropped). The line keeps its feature (id, properties), its other end and its direction:
 * drawn on from its last end, the positions are added after it; from its first end, before it, turned around. The
 * line (its feature, or its part when the MultiLineString has others) becomes the selection; selected items of other
 * features are kept. Not an end of a line → `not-a-line-end`; no position besides the end → `too-few-vertices`
 */
export function ExtendLine(
  value: DrawCollection,
  selection: Selection,
  end: VertexRef,
  positions: readonly Position[],
  options: ConnectOptions = {},
): Result<{ value: DrawCollection; selection: Selection }, ConnectReason> {
  const precision = CheckPrecision(options.precision ?? DEFAULT_PRECISION);
  const r = Resolve(value, end);
  if (!r.ok) return r;
  if (!IsEnd(value, r.value)) return { ok: false, reason: "not-a-line-end", detail: end };
  const { featureIndex: fi, part, index } = r.value;
  const f = value.features[fi]!;
  const parts = ToParts(f.geometry);
  const line = parts[part]![0]!;
  const tip = line[index]!;
  const added: Position[] = [];
  for (const p of positions) {
    const q = RoundPosition(p, precision);
    if (!SamePosition(added.at(-1) ?? tip, q)) added.push(q);
  }
  if (added.length === 0) return { ok: false, reason: "too-few-vertices", detail: { featureId: f.id, path: end.path, min: 1, remaining: 0 } };
  const atEnd = index === line.length - 1;
  const next = atEnd ? [...line, ...added] : [...added.reverse(), ...line];
  const features = value.features.slice();
  features[fi] = WithGeometry(
    f,
    FromParts(
      f.geometry.type,
      parts.map((rings, p) => (p === part ? [next] : rings)),
    ),
  );
  const item: SelectionItem = parts.length > 1 ? { kind: "part", featureId: f.id, path: [part] } : { kind: "feature", featureId: f.id, path: [] };
  return { ok: true, value: { value: { ...value, features }, selection: [...selection.filter((s) => s.featureId !== f.id), item] } };
}

/**
 * A line drawn from or to the ends of lines (join on snap in `line` mode). `positions` are as drawn, `start` is the end
 * of a line the first of them is on, `end` the end of a line the last of them is on (one or both):
 * - only `start`: that line is drawn on from its end (ExtendLine)
 * - only `end`: that line is drawn on backwards from its end (ExtendLine with the positions reversed); its direction,
 *   id and properties stay
 * - both: the line of `start`, the drawn line and the line of `end` become one line (JoinLines: the line of `start`
 *   keeps its feature, its direction and its place; the other line goes, a part from its MultiLineString or a feature
 *   when nothing of it is left). Both on the same line (a LineString, or the same part of a MultiLineString) →
 *   `closes-ring`
 * Joining at edges is not done here (a line drawn onto an edge only snaps there). The line becomes the selection, as
 * ExtendLine and JoinLines make it
 */
export function ConnectDrawnLine(
  value: DrawCollection,
  selection: Selection,
  positions: readonly Position[],
  ends: { start?: VertexRef; end?: VertexRef },
  options: ConnectOptions = {},
): Result<{ value: DrawCollection; selection: Selection }, ConnectReason> {
  const { start, end } = ends;
  if (!start && !end) return { ok: false, reason: "nothing-to-join" };
  if (!start) return ExtendLine(value, selection, end!, positions.slice().reverse(), options);
  if (!end) return ExtendLine(value, selection, start, positions, options);
  const a = Resolve(value, start);
  const b = Resolve(value, end);
  if (!a.ok) return a;
  if (!b.ok) return b;
  if (!IsEnd(value, b.value)) return { ok: false, reason: "not-a-line-end", detail: end };
  if (SameLine(a.value, b.value)) return { ok: false, reason: "closes-ring", detail: { start, end } };
  const drawn = ExtendLine(value, selection, start, positions, options);
  if (!drawn.ok) return drawn;
  // The line drawn on is the last item of its selection; its new end is at `end` (the same position: merge 0 joins them)
  const line = drawn.value.selection.at(-1)!;
  return JoinLines(drawn.value.value, drawn.value.selection, [line, { kind: "vertex", ...end }], { precision: options.precision });
}
